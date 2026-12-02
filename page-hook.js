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
		'This is not available for timetables saved by the HKUST Timetable Addon ' +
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
					.catch((err) => ({ error: 'HKUST Timetable Addon: ' + (err && err.message ? err.message : err) }))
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
})();
