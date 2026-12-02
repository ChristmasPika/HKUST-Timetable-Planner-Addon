/*
 * Instructor letter grades from UST Rankings (https://ust-rankings.com).
 *
 * UST Rankings publishes its data as Parquet files on a public CDN and
 * computes rankings in the browser. This module downloads the same files
 * and reproduces the letter grade shown on its Instructor Rankings page
 * with the default "learning" preset (checked against the site):
 *
 *   score      = sum over criteria of bayesian rating x preset weight
 *   percentile = position among instructors teaching that term, or among
 *                all ranked instructors if not teaching that term
 *   grade      = letterGrade(percentile)
 *
 * Runs in the background script. Results are cached per dataset
 * generation and term.
 */
import { parquetRead } from './vendor/hyparquet/src/index.js';
import { decompress } from './vendor/fzstd/index.mjs';

const CDN = 'https://ust-rankings-data.sgp1.cdn.digitaloceanspaces.com';
const CACHE_KEY = 'ratingsCache';
const LATEST_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CACHED_TERMS = 4;

// UST Rankings' default "learning" preset for instructors.
const WEIGHTS = { content: 0.2667, teaching: 0.2667, grading: 0.1, workload: 0.0333, course: 0.0833, instructor: 0.25 };
const CRITERIA = Object.keys(WEIGHTS);

const GRADE_STEPS = [[0.9, 'A+'], [0.8, 'A'], [0.75, 'A-'], [0.6, 'B+'], [0.45, 'B'], [0.35, 'B-'], [0.3, 'C+'], [0.25, 'C'], [0.2, 'C-'], [0.1, 'D'], [0, 'F']];

function letterGrade(p) {
	for (const [min, g] of GRADE_STEPS) if (p >= min) return g;
	return 'F';
}

/** Names are matched case-insensitively, ignoring spacing. */
export function nameKey(name) {
	return String(name || '').toUpperCase().replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim();
}

const COMPRESSORS = { ZSTD: (input) => decompress(input) };

async function fetchJson(url, init) {
	const res = await fetch(url, init);
	if (!res.ok) throw new Error('UST Rankings data unavailable (' + res.status + ')');
	return res.json();
}

async function fetchBuffer(url) {
	const res = await fetch(url, { cache: 'force-cache' });
	if (!res.ok) throw new Error('UST Rankings data unavailable (' + res.status + ')');
	return res.arrayBuffer();
}

function readRows(file, columns) {
	return new Promise((resolve, reject) => {
		parquetRead({ file, columns, compressors: COMPRESSORS, onComplete: resolve }).catch(reject);
	});
}

let latest = null; // { generation, manifest, checkedAt }

async function getLatest() {
	if (latest && Date.now() - latest.checkedAt < LATEST_TTL_MS) return latest;
	const pointer = await fetchJson(CDN + '/latest.json', { cache: 'no-store' });
	if (!/^[0-9a-f]{64}$/.test(pointer.generation) || pointer.manifest !== `${CDN}/${pointer.generation}/manifest.json`) {
		throw new Error('Unexpected UST Rankings data pointer');
	}
	const manifest = await fetchJson(pointer.manifest, { cache: 'force-cache' });
	latest = { generation: pointer.generation, manifest, checkedAt: Date.now() };
	return latest;
}

function artifactUrl(manifest, name) {
	const a = manifest.artifacts && manifest.artifacts[name];
	if (!a || typeof a.url !== 'string' || !a.url.startsWith(CDN + '/')) throw new Error('UST Rankings file missing: ' + name);
	return a.url;
}

/**
 * Computes { term, grades: {nameKey: grade} } for one planner term. If
 * UST Rankings has no data for that term yet, its latest term is used.
 */
async function computeGrades(manifest, plannerTerm) {
	const [instructorsBuf, aliasesBuf, eventsBuf, ratingsBuf] = await Promise.all(
		['instructors.parquet', 'instructor-aliases.parquet', 'instructor-identity-events.parquet', 'instructor-ratings.parquet'].map(
			(n) => fetchBuffer(artifactUrl(manifest, n))
		)
	);

	// Merged identities: follow retired -> survivor.
	const events = await readRows(eventsBuf, ['event_type', 'retired_uuid', 'survivor_uuid']);
	const survivor = new Map();
	for (const [type, retired, surv] of events) if (type === 'merge' && retired && surv) survivor.set(retired, surv);
	const resolve = (uuid) => {
		for (let i = 0; i < 20 && survivor.has(uuid); i++) uuid = survivor.get(uuid);
		return uuid;
	};

	const instructors = await readRows(instructorsBuf, ['uuid', 'canonical_name']);
	const known = new Set(instructors.map((r) => r[0]));

	// Pick the term: the planner's own if UST Rankings has it, else its latest.
	const ratings = await readRows(ratingsBuf, ['uuid', 'term_num', 'term_code', 'is_teaching', 'criterion', 'bayesian']);
	let term = null;
	let latestNum = -Infinity;
	let latestCode = null;
	for (const r of ratings) {
		const num = Number(r[1]);
		if (r[2] === plannerTerm) term = plannerTerm;
		if (num > latestNum) {
			latestNum = num;
			latestCode = r[2];
		}
	}
	term = term || latestCode;

	const byUuid = new Map();
	const active = new Set();
	for (const [uuid, , code, teaching, criterion, bayesian] of ratings) {
		if (code !== term || !(criterion in WEIGHTS)) continue;
		let c = byUuid.get(uuid);
		if (!c) byUuid.set(uuid, (c = {}));
		c[criterion] = Number(bayesian);
		if (teaching) active.add(uuid);
	}

	const scored = [];
	for (const [uuid, c] of byUuid) {
		// Like the site: retired identities and incomplete ratings are not ranked.
		if (!known.has(uuid) || survivor.has(uuid)) continue;
		if (CRITERIA.some((k) => typeof c[k] !== 'number' || !Number.isFinite(c[k]))) continue;
		scored.push({ uuid, score: CRITERIA.reduce((s, k) => s + c[k] * WEIGHTS[k], 0) });
	}

	const percentiles = (list) => {
		list.sort((a, b) => b.score - a.score || (a.uuid < b.uuid ? -1 : 1));
		const out = new Map();
		let prev;
		let rank = 0;
		list.forEach((x, i) => {
			if (x.score !== prev) rank = i + 1;
			prev = x.score;
			out.set(x.uuid, list.length === 1 ? 1 : (list.length - rank) / (list.length - 1));
		});
		return out;
	};
	const activePct = percentiles(scored.filter((x) => active.has(x.uuid)));
	const allPct = percentiles(scored.slice());

	const gradeOf = new Map();
	for (const { uuid } of scored) gradeOf.set(uuid, letterGrade(activePct.has(uuid) ? activePct.get(uuid) : allPct.get(uuid)));

	// Every known spelling of a name -> grade of the surviving identity.
	const grades = {};
	const addName = (name, uuid) => {
		const g = gradeOf.get(resolve(uuid));
		const key = nameKey(name);
		if (g && key && !(key in grades)) grades[key] = g;
	};
	for (const [uuid, name] of instructors) addName(name, uuid);
	const aliases = await readRows(aliasesBuf, ['uuid', 'name']);
	for (const [uuid, name] of aliases) addName(name, uuid);

	return { term, grades };
}

const inFlight = new Map();

async function gradesFor(storage, plannerTerm) {
	const { generation, manifest } = await getLatest();
	const got = await storage.get(CACHE_KEY);
	let cache = got && got[CACHE_KEY];
	if (!cache || cache.generation !== generation) cache = { generation, terms: {} };
	if (cache.terms[plannerTerm]) return cache.terms[plannerTerm];

	const key = generation + ':' + plannerTerm;
	if (!inFlight.has(key)) {
		inFlight.set(
			key,
			computeGrades(manifest, plannerTerm)
				.then(async (result) => {
					const fresh = ((await storage.get(CACHE_KEY)) || {})[CACHE_KEY];
					const next = fresh && fresh.generation === generation ? fresh : { generation, terms: {} };
					next.terms[plannerTerm] = result;
					const keep = Object.keys(next.terms).slice(-MAX_CACHED_TERMS);
					next.terms = Object.fromEntries(keep.map((t) => [t, next.terms[t]]));
					await storage.set({ [CACHE_KEY]: next });
					return result;
				})
				.finally(() => inFlight.delete(key))
		);
	}
	return inFlight.get(key);
}

/**
 * Looks up letter grades for instructor names as listed in the planner.
 * Returns { term, grades: {name: grade | null} }; null means "not on UST Rankings".
 */
export async function lookupGrades(storage, plannerTerm, names) {
	const { term, grades } = await gradesFor(storage, String(plannerTerm));
	const out = {};
	for (const n of names) out[n] = grades[nameKey(n)] || null;
	return { term, grades: out };
}
