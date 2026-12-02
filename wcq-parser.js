/*
 * Parsers for the public HKUST Class Schedule & Quota pages
 * (https://w5.ab.ust.hk/wcq/cgi-bin/<term>/...).
 *
 * They turn the HTML into the same JSON shape the Timetable Planner's
 * own server returns from /planner/course and /selector/query, so the
 * planner UI can use it unchanged.
 *
 * Pure functions that take a parsed Document; no extension APIs.
 */
var WcqParser = (function () {
	'use strict';

	const DAYS = { Mo: 1, Tu: 2, We: 3, Th: 4, Fr: 5, Sa: 6, Su: 7 };

	function text(node) {
		return (node ? node.textContent : '').replace(/\s+/g, ' ').trim();
	}

	function toInt(value) {
		const m = String(value).match(/-?\d+/);
		return m ? parseInt(m[0], 10) : 0;
	}

	/** "09:30AM" -> 930, "12:50PM" -> 1250 */
	function parseClock(value) {
		const m = value.match(/^(\d{1,2}):(\d{2})\s*([AP])M$/i);
		if (!m) return null;
		let hour = parseInt(m[1], 10) % 12;
		if (m[3].toUpperCase() === 'P') hour += 12;
		return hour * 100 + parseInt(m[2], 10);
	}

	/**
	 * A "Date & Time" cell holds lines like
	 *   "01-SEP-2026 - 17-SEP-2026" / "TuTh 12:00PM - 12:50PM" / "TBA".
	 * Returns {range, times: [{day_of_week, start, end}]}: range is the
	 * date-range line ('' if none) and day 0 means TBA, as on the planner
	 * server.
	 */
	function parseTimes(cell) {
		const lines = [];
		cell.childNodes.forEach((n) => {
			const t = text(n);
			if (t) lines.push(t);
		});

		let range = '';
		const out = [];
		for (const line of lines) {
			const dm = line.match(/^(\d{2}-[A-Z]{3}-\d{4})\s*-\s*(\d{2}-[A-Z]{3}-\d{4})$/i);
			if (dm) {
				range = line.toUpperCase();
				continue;
			}
			const m = line.match(/^((?:Mo|Tu|We|Th|Fr|Sa|Su)+)\s+(\S+)\s*-\s*(\S+)$/);
			if (m) {
				const start = parseClock(m[2]);
				const end = parseClock(m[3]);
				if (start === null || end === null) continue;
				for (const d of m[1].match(/.{2}/g)) {
					out.push({ day_of_week: DAYS[d], start, end });
				}
			} else if (/^TBA$/i.test(line)) {
				out.push({ day_of_week: 0, start: 0, end: 0 });
			}
		}
		if (out.length === 0) out.push({ day_of_week: 0, start: 0, end: 0 });
		return { range, times: out };
	}

	function names(cell) {
		if (!cell) return [];
		const links = cell.querySelectorAll('a');
		if (links.length) return Array.from(links, text).filter(Boolean);
		const t = text(cell);
		return t && t !== 'TBA' ? [t] : [];
	}

	/** Stable positive id per course, far away from the server's ids. */
	function courseId(subject, code) {
		let h = 0;
		const s = subject + code;
		for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
		return 900000000 + (Math.abs(h) % 99999999);
	}

	/** Terms offered in the site's own term switcher, e.g. ["2620","2610"]. */
	function parseTermList(doc) {
		const terms = new Set();
		doc.querySelectorAll('a[href*="/wcq/cgi-bin/"]').forEach((a) => {
			const m = a.getAttribute('href').match(/\/wcq\/cgi-bin\/(\d{4})\/?$/);
			if (m) terms.add(m[1]);
		});
		return Array.from(terms);
	}

	/** Subject codes for a term, e.g. ["ACCT","AESF",...]. */
	function parseSubjectList(doc) {
		const subjects = new Set();
		doc.querySelectorAll('a[href*="/subject/"]').forEach((a) => {
			const m = a.getAttribute('href').match(/\/subject\/([A-Z]{4})$/);
			if (m) subjects.add(m[1]);
		});
		return Array.from(subjects).sort();
	}

	/** All courses on a subject page, in the planner's "metadata" shape. */
	function parseSubjectPage(doc) {
		const courses = [];

		doc.querySelectorAll('#classes .course').forEach((courseEl) => {
			const heading = text(courseEl.querySelector('.subject'));
			const hm = heading.match(/^([A-Z]{4})\s+(\w+)\s+-\s+(.*?)\s*\((\d+(?:\.\d+)?)\s+units?\)\s*$/);
			if (!hm) return;
			const [, subject, code, name, units] = hm;

			const sections = [];
			let current = null;

			courseEl.querySelectorAll('table.sections > tbody > tr, table.sections > tr').forEach((tr) => {
				const isMain = tr.classList.contains('mainRow');
				const isOther = tr.classList.contains('otherRow');
				if (!isMain && !isOther) return;

				const tds = tr.children;
				if (tds.length < 4) return;

				if (isMain) {
					const sm = text(tds[0]).match(/^(\S+)\s*\((\d+)\)/);
					if (!sm) {
						current = null;
						return;
					}
					current = {
						section: sm[1],
						number: parseInt(sm[2], 10),
						quota: toInt(text(tds[5])),
						enrolled: toInt(text(tds[6])),
						available: toInt(text(tds[7])),
						waitlist: toInt(text(tds[8])),
						sessions: [],
						_rows: [],
						_instructors: new Set(),
					};
					sections.push(current);
				}
				if (!current) return;

				let venue = text(tds[2]);
				if (/^TBA$/i.test(venue)) venue = '';

				names(tds[3]).forEach((n) => current._instructors.add(n));
				names(tds[4]).forEach((n) => current._instructors.add(n));

				current._rows.push({ ...parseTimes(tds[1]), venue });
			});

			for (const s of sections) {
				// Matches the planner server (checked against its data for
				// every course in 14 subjects): a section's weekly slots come
				// only from the rows sharing the first row's date range, so
				// later one-off rows (exam nights, make-up classes, room moves)
				// do not add slots. Duplicate slots are shown once, with the
				// venue of the first row listing them.
				const firstRange = s._rows.length ? s._rows[0].range : '';
				for (const row of s._rows) {
					if (row.range !== firstRange) continue;
					for (const t of row.times) {
						const dup = s.sessions.some(
							(x) => x.day_of_week === t.day_of_week && x.start === t.start && x.end === t.end
						);
						if (!dup) s.sessions.push({ ...t, venue: row.venue, instructors: null });
					}
				}
				const instructors = Array.from(s._instructors);
				delete s._instructors;
				delete s._rows;
				s.sessions.forEach((x) => (x.instructors = instructors));
			}

			courses.push({
				id: courseId(subject, code),
				subject,
				code,
				name,
				credits: Number(units),
				matching: false,
				is_favourited: false,
				is_subscribed: null,
				sections,
				is_planned: false,
			});
		});

		return courses;
	}

	return { parseTermList, parseSubjectList, parseSubjectPage, parseTimes, parseClock };
})();
