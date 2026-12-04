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
	const CHANNEL = 'hkust-timetable-addon';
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

	window.addEventListener('message', (e) => {
		const d = e.data;
		if (e.source !== window || !d || d.channel !== CHANNEL || d.dir !== 'to-page') return;
		const p = pending.get(d.id);
		if (!p) return;
		pending.delete(d.id);
		if (d.error) p.reject(new Error(d.error));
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
					list: [heading('Subjects')].concat(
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
				return { error: false, list: courses.map(courseItem) };
			}
			case 'search': {
				const courses = await ask('search', { term, query: value || '' });
				return { error: false, list: courses.map(courseItem) };
			}
			default:
				// Common Core categories, Favourites and My Plan live on the server.
				return { error: false, list: [] };
		}
	}

	async function courseDetail(term, subject, code) {
		const courses = await ask('courses', { term, subject });
		const course = courses.find((c) => c.code === code);
		return course ? { error: false, metadata: course } : { error: 'Course not found in Class Schedule & Quota.' };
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
		if (path === '/selector/query' && isOffline(q.get('semester'))) {
			const term = q.get('semester');
			return () => selectorQuery(term, q.get('type'), q.get('value'));
		}
		if ((m = path.match(/^\/planner\/course\/(\d{4})$/)) && isOffline(m[1])) {
			const term = m[1];
			return () => courseDetail(term, q.get('subject'), q.get('code'));
		}
		if (path === '/course/plan' && isOffline(body.semester)) {
			return () => ({ error: UNSUPPORTED });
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
	warmGrades();
	semesterInput.on('semester-changed', warmGrades);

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
