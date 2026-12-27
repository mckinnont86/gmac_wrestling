#!/usr/bin/env node
// College Film finder: keeps college.js (the "College Film" tab) fed with new
// matches for the wrestlers below.
//
//   node scripts/college.mjs find            look for new matches -> state "pending"
//   node scripts/college.mjs issue [--force] Mondays (or --force): write .college-issue.md
//                                            from pending and mark them "proposed"
//   node scripts/college.mjs apply <event>   issue closed: add ticked matches to college.js,
//                                            unticked ones are never suggested again
//   node scripts/college.mjs check           validate college.js (and re-render it canonically)
//
// Sources: YouTube Data API search (when YT_API_KEY is set: best coverage) plus the
// RSS feeds of channels that post full college matches (no key needed).
// State lives in .github/college-state.json. Wrestlers are listed in WRESTLERS.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'college.js');
const STATE = path.join(ROOT, '.github', 'college-state.json');
const ISSUE_OUT = path.join(ROOT, '.college-issue.md');
const RESULT_OUT = path.join(ROOT, '.college-result.md');

// key: short id used in the issue. match: lower-case strings, ANY of which must be in
// the video title. exclude: lower-case strings that mean it's a different person.
export const WRESTLERS = [
  { key: 'sinclair', name: 'Aeoden Sinclair', school: 'Mizzou',        weight: '184', match: ['aeoden sinclair', 'aoden sinclair', 'aeoden', 'sinclair (miz', 'sinclair, miz'], team: ['missouri', 'mizzou'] },
  { key: 'stoner',   name: 'Jarrett Stoner',  school: 'Mizzou',        weight: '285', match: ['jarrett stoner', 'stoner (miz', 'stoner, miz'], team: ['missouri', 'mizzou'] },
  { key: 'barr',     name: 'Josh Barr',       school: 'Penn State',    weight: '197', match: ['josh barr', 'barr (psu', 'barr, penn', "barr (penn"], team: ['penn state'] },
  { key: 'little',   name: 'Stephen Little',  school: 'Little Rock',   weight: '197', match: ['stephen little', 'steven little'], team: ['little rock'] },
  { key: 'sasso',    name: 'Sonny Sasso',     school: 'Virginia Tech', weight: '197', match: ['sonny sasso'], team: ['virginia tech'] },
  { key: 'kueter',   name: 'Ben Kueter',      school: 'Iowa',          weight: '285', match: ['kueter', 'keuter'], team: [/\biowa\b(?! state)/] },
  { key: 'taylor',   name: 'Nathan Taylor',   school: 'Lehigh',        weight: '285', match: ['nathan taylor'], exclude: ['(penn)', /\bpenn\b(?! state)/, 'new jersey', 'connecticut', 'pewaukee', 'oconomowoc'], team: ['lehigh'] },
];

// Channels that post full college matches (RSS shows each channel's latest 15 uploads).
const CHANNELS = {
  'UCLnfOCTbfqMy_3ah8OmTHEQ': 'Big 12 Conference',
  'UC84MJBTTmdCIaLMiI7Hx1Pw': 'Big Ten Wrestling',
  'UCYbbpwosQ0a2d3ygPpruJ1w': 'NCAA Championships',
  'UC0OFPvrlWV-FiAVIYjBHkQg': 'FloWrestling',
  'UC0hy7TcR1gGD8nQBqrF2FaA': 'ACC Digital Network',
  'UC0jG98gFDUvTAAwU2FCWJgg': '1W Vault',
  'UCoh_uflzZEr3PTJ07aLWYxA': 'wrestleguy 77',
  'UCXmtjT8iO5BaMDvKOxcvgWw': 'USA Wrestling',
  'UCi8PYovluicFUUD_YxJIcMA': 'United World Wrestling',
};

// Not a match: interviews, technique, previews, features...
const NOT_A_MATCH = /\b(interview|podcast|presser|press conference|explains?|technique|tuesday|breakdown|reaction|preview|predict|recap|spotlight(ing)?|status|feature|documentary|commits?|signs?|mic'?d|vlog|q&a|talks?|on (win|dealing|beating)|before the|after (huge|his|the)|every .* final|greatest|top \d+|ranking|bracket)\b/i;
const MIN_SECONDS = 40, MAX_SECONDS = 30 * 60;
const PER_WRESTLER_PER_ISSUE = 8;

// ── helpers ──
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = iso => { const d = new Date(iso); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`; };
const fmtDur = s => s == null ? '' : hms(s);
const decode = s => String(s).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const today = () => new Date();
export function seasonStart(now = today()) {
  const y = now.getUTCMonth() >= 9 ? now.getUTCFullYear() : now.getUTCFullYear() - 1; // Oct 1
  return new Date(Date.UTC(y, 9, 1));
}
function isoDur(s) { // PT9M31S -> 571
  const m = String(s || '').match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : null;
}

export function whoIsIn(title) {
  const t = ' ' + String(title).toLowerCase() + ' ';
  return WRESTLERS.filter(w => w.match.some(m => t.includes(m)) && !(w.exclude || []).some(x => x instanceof RegExp ? x.test(t) : t.includes(x))).map(w => w.key);
}
// A full dual / team upload: long video, wrestling in the title, a team of ours named.
const DUALISH = /\b(dual|duals|vs\.?|at)\b/i;
export function fullDualTeams(title, channel, seconds) {
  const t = String(title).toLowerCase();
  if (seconds != null && seconds <= MAX_SECONDS) return [];
  if (!/wrestl/.test(t + ' ' + String(channel).toLowerCase()) || !DUALISH.test(t) || NOT_A_MATCH.test(title)) return [];
  return WRESTLERS.filter(w => (w.team || []).some(x => x instanceof RegExp ? x.test(t) : t.includes(x))).map(w => w.key);
}
// "1:52:10 285 - Jarrett Stoner vs ..." in a description -> seconds, for that wrestler.
export function startFromDescription(desc, key) {
  const w = WRESTLERS.find(x => x.key === key); if (!w || !desc) return null;
  for (const line of String(desc).split(/\n/)) {
    const l = line.toLowerCase();
    if (!w.match.some(m => l.includes(m)) || (w.exclude || []).some(x => x instanceof RegExp ? x.test(l) : l.includes(x))) continue;
    const m = line.match(/(?:^|[^\d:])((?:\d{1,2}:)?\d{1,2}:\d{2})(?![\d:])/);
    if (m) return toSeconds(m[1]);
  }
  return null;
}
export const toSeconds = hms => hms.split(':').reduce((n, x) => n * 60 + (+x), 0);
export const hms = s => { const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };

export function looksLikeMatch(title, seconds) {
  if (NOT_A_MATCH.test(title)) return false;
  if (/highlight/i.test(title) && !/full match/i.test(title)) return false;
  if (seconds != null && (seconds < MIN_SECONDS || seconds > MAX_SECONDS)) return false;
  return true;
}
// Page title: the "A vs B" part of a YouTube title, without channel/series cruft.
export function cleanTitle(title, keys) {
  let parts = decode(title).split(/\s+\|\s+/).map(s => s.trim()).filter(Boolean);
  const names = WRESTLERS.filter(w => keys.includes(w.key)).flatMap(w => w.match);
  let best = parts.find(p => /\bvs?\.?\b/i.test(p) && names.some(n => p.toLowerCase().includes(n)))
          || parts.find(p => /\bvs?\.?\b/i.test(p)) || parts[0] || 'Match';
  best = best.replace(/^[A-Z0-9 !?'#]{4,}\s+[-–:]\s+/, '').replace(/\s+at the \d{4}.*$/i, '')
             .replace(/\bfull match\b/ig, '').replace(/\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g, '')
             .replace(/\(\s*\)/g, '').replace(/\s{2,}/g, ' ').replace(/[\s:|–-]+$/, '').trim();
  return best.length > 90 ? best.slice(0, 87).trimEnd() + '…' : best;
}

// ── state + data ──
function loadState() {
  const s = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
  return { seen: s.seen || {}, pending: s.pending || {}, proposed: s.proposed || {}, lastIssue: s.lastIssue || null };
}
function saveState(s) {
  fs.writeFileSync(STATE, JSON.stringify({ lastIssue: s.lastIssue, seen: s.seen, pending: s.pending, proposed: s.proposed }, null, 1) + '\n');
}
export function loadFilm(text = fs.existsSync(DATA) ? fs.readFileSync(DATA, 'utf8') : '') {
  if (!text.trim()) return [];
  const ctx = { window: {} };
  vm.runInNewContext(text, ctx, { timeout: 1000 });
  const film = ctx.window.COLLEGE_FILM;
  if (!Array.isArray(film)) throw new Error('college.js must set window.COLLEGE_FILM = [ ... ]');
  return JSON.parse(JSON.stringify(film));
}
export function validate(film) {
  const errs = [];
  film.forEach((e, i) => {
    if (!e || typeof e.title !== 'string') errs.push(`entry ${i + 1}: missing title`);
    if (!Array.isArray(e.videos)) errs.push(`${e && e.title}: videos should be a list`);
    (e.videos || []).forEach((v, j) => {
      if (!v || typeof v.url !== 'string' || !/^https:\/\/(youtu\.be\/|www\.youtube\.com\/watch\?v=|vimeo\.com\/)/.test(v.url)) errs.push(`${e.title} video ${j + 1}: bad url`);
      if (!v || typeof v.title !== 'string') errs.push(`${e.title} video ${j + 1}: missing title`);
      if (v && 'start' in v && !/^(\d{1,2}:)?\d{1,2}:\d{2}$/.test(String(v.start))) errs.push(`${e.title} video ${j + 1}: start should look like 1:52:10`);
      Object.keys(v || {}).forEach(k => { if (!['title', 'url', 'date', 'note', 'newtab', 'start'].includes(k)) errs.push(`${e.title} video ${j + 1}: unknown field ${k}`); });
    });
  });
  return errs;
}
// Canonical file: wrestlers in WRESTLERS order (others kept after), one video per line.
export function render(film) {
  const byTitle = new Map(film.map(e => [e.title, e]));
  const ordered = WRESTLERS.map(w => {
    const e = byTitle.get(w.name) || { videos: [] };
    byTitle.delete(w.name);
    return { title: w.name, meta: `${w.school} · ${w.weight}`, group: true, videos: e.videos || [] };
  }).concat([...byTitle.values()]);
  const J = o => JSON.stringify(o);
  const lines = [
    '/* College Film: college matches for Grady to watch (the "College Film" tab).',
    '   Filled by the weekly College film finder: it opens an issue listing new matches;',
    '   tick the ones to add and close the issue. Hand edits are fine: strict JSON,',
    '   one video per line, newest first. Wrestlers are set in scripts/college.mjs. */',
    'window.COLLEGE_FILM = [',
  ];
  ordered.forEach((e, i) => {
    const head = { title: e.title }; if (e.meta) head.meta = e.meta; head.group = true;
    lines.push('  ' + J(head).slice(0, -1) + ',"videos":[');
    e.videos.forEach((v, j) => {
      const o = { title: v.title, url: v.url }; if (v.start) o.start = v.start; if (v.date) o.date = v.date; if (v.note) o.note = v.note; if (v.newtab) o.newtab = true;
      lines.push('    ' + J(o) + (j < e.videos.length - 1 ? ',' : ''));
    });
    lines.push('  ]}' + (i < ordered.length - 1 ? ',' : ''));
  });
  lines.push('];', '');
  return lines.join('\n');
}
const filmUrls = film => new Set(film.flatMap(e => (e.videos || []).map(v => (v.url.match(/(?:youtu\.be\/|v=)([A-Za-z0-9_-]{11})/) || [])[1]).filter(Boolean)));

// ── sources ──
async function getJSON(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'gmac-wrestling-college-film' } });
  if (!r.ok) throw new Error(`${r.status} ${url.replace(/key=[^&]+/, 'key=***')}`);
  return r.json();
}
async function fromApi(key, since, log) {
  const out = new Map();
  for (const w of WRESTLERS) {
    const q = encodeURIComponent(`"${w.name}" wrestling`);
    const res = await getJSON(`https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&order=date&maxResults=25&publishedAfter=${since.toISOString()}&q=${q}&key=${key}`);
    for (const it of res.items || []) {
      const id = it.id && it.id.videoId; if (!id) continue;
      out.set(id, { id, title: decode(it.snippet.title), channel: decode(it.snippet.channelTitle), published: it.snippet.publishedAt });
    }
  }
  const ids = [...out.keys()];
  for (let i = 0; i < ids.length; i += 50) {
    const res = await getJSON(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails,status,snippet&id=${ids.slice(i, i + 50).join(',')}&key=${key}`);
    for (const v of res.items || []) {
      const c = out.get(v.id); if (!c) continue;
      c.seconds = isoDur(v.contentDetails && v.contentDetails.duration);
      c.embeddable = !(v.status && v.status.embeddable === false);
      c.description = (v.snippet && v.snippet.description) || '';
    }
  }
  log.push(`YouTube search: ${out.size} results`);
  return [...out.values()];
}
async function fromRss(since, log) {
  const out = [];
  let ok = 0;
  for (const [cid, name] of Object.entries(CHANNELS)) {
    try {
      const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${cid}`);
      if (!r.ok) throw new Error(String(r.status));
      const xml = await r.text(); ok++;
      for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
        const e = m[1];
        const id = (e.match(/<yt:videoId>([^<]+)</) || [])[1];
        const title = decode((e.match(/<title>([^<]*)</) || [])[1] || '');
        const published = (e.match(/<published>([^<]+)</) || [])[1];
        const description = decode((e.match(/<media:description>([\s\S]*?)<\/media:description>/) || [])[1] || '');
        if (id && published && new Date(published) >= since) out.push({ id, title, channel: name, published, description });
      }
    } catch (err) { log.push(`RSS ${name}: ${err.message}`); }
  }
  log.push(`Channel feeds: ${ok}/${Object.keys(CHANNELS).length} read`);
  return out;
}
async function embeddableOEmbed(id) { // 401/403 = embedding turned off
  try {
    const r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}`);
    return r.status === 200 ? true : (r.status === 401 || r.status === 403 ? false : null);
  } catch { return null; }
}

// ── commands ──
async function find() {
  const state = loadState(), film = loadFilm(), have = filmUrls(film);
  const since = seasonStart(), log = [];
  let cands = [];
  if (process.env.YT_API_KEY) {
    try { cands = cands.concat(await fromApi(process.env.YT_API_KEY, since, log)); }
    catch (err) { log.push(`YouTube search failed: ${err.message}`); }
  } else log.push('YouTube search: off (no YT_API_KEY secret), channel feeds only');
  cands = cands.concat(await fromRss(since, log));
  // --extra file.json: more candidates in the same shape (used to seed / test)
  const xi = process.argv.indexOf('--extra');
  if (xi > 0) { const x = JSON.parse(fs.readFileSync(process.argv[xi + 1], 'utf8')); cands = cands.concat(x); log.push(`Extra: ${x.length}`); }
  let added = 0;
  for (const c of cands) {
    if (state.seen[c.id] || state.pending[c.id] || state.proposed[c.id] || have.has(c.id)) continue;
    let keys = whoIsIn(c.title), starts = {}, dual = false;
    if (keys.length && looksLikeMatch(c.title, c.seconds)) {
      // a single match (a long one might still be a dual with names in the title)
      if (c.seconds != null && c.seconds > MAX_SECONDS) dual = true;
    } else {
      // Not a named single match: maybe a dual / condensed replay with his match inside.
      const long = c.seconds != null && c.seconds > MAX_SECONDS;
      if (NOT_A_MATCH.test(c.title) || !(long || /\b(dual|duals|replay|condensed)\b|\bvs\.?\b/i.test(c.title))) continue;
      const teams = fullDualTeams(c.title, c.channel, c.seconds);
      const named = WRESTLERS.filter(w => startFromDescription(c.description, w.key) != null).map(w => w.key);
      keys = [...new Set([...named, ...teams])];
      if (!keys.length || (c.seconds == null && !named.length && !/\bdual/i.test(c.title))) continue;
      dual = true;
    }
    if (dual) for (const k of keys) { const s = startFromDescription(c.description, k); if (s != null) starts[k] = s; }
    if (c.embeddable == null) c.embeddable = await embeddableOEmbed(c.id);
    state.pending[c.id] = { title: c.title, channel: c.channel, published: c.published, seconds: c.seconds ?? null, embeddable: c.embeddable !== false, w: keys, dual, starts };
    added++;
  }
  saveState(state);
  console.log(log.join('\n'));
  console.log(`New matches found: ${added}. Waiting for the weekly issue: ${Object.keys(state.pending).length}.`);
}

function issue(force) {
  const state = loadState();
  const now = today();
  if (!force && now.getUTCDay() !== 1) { console.log('Not Monday: no issue.'); return; }
  const pend = Object.entries(state.pending).sort((a, b) => b[1].published.localeCompare(a[1].published));
  if (!pend.length) { state.lastIssue = now.toISOString().slice(0, 10); saveState(state); console.log('Nothing new this week.'); return; }
  const lines = [
    `**${pend.length} new college match${pend.length === 1 ? '' : 'es'} found.** Tick the ones to add to the College Film tab, then **close this issue**.`,
    'Unticked ones won\'t be suggested again. Tap a link to preview it on YouTube first.',
    'Full duals: if a line asks for a start time, edit the issue and add it at the very end of that line, with an @ in front (for example @ 1:52:10).',
    '',
  ];
  let shown = 0;
  for (const w of WRESTLERS) {
    const mine = pend.filter(([, c]) => c.w[0] === w.key);
    if (!mine.length) continue;
    lines.push(`### ${w.name} · ${w.school} · ${w.weight}`);
    mine.slice(0, PER_WRESTLER_PER_ISSUE).forEach(([id, c]) => {
      const also = c.w.slice(1).map(k => WRESTLERS.find(x => x.key === k).name);
      const st = (c.starts || {})[c.w[0]];
      const startBit = !c.dual ? '' : st != null ? `▶️ full dual, starts at his match (${hms(st)})` : '⏱️ full dual: type @ and his start time at the end of this line (for example 1:52:10)';
      const bits = [c.channel, fmtDate(c.published), fmtDur(c.seconds), startBit, c.embeddable ? '' : '⚠️ opens on YouTube (won\'t play on the site)', also.length ? `also added to ${also.join(', ')}` : ''].filter(Boolean);
      const link = st != null ? `https://youtu.be/${id}?t=${st}` : `https://youtu.be/${id}`;
      lines.push(`- [ ] [${cleanTitle(c.title, c.w).replace(/[[\]]/g, '')}](${link}) · ${bits.join(' · ')} <!-- yt:${id} -->`);
      state.proposed[id] = c; delete state.pending[id]; shown++;
    });
    lines.push('');
  }
  const left = Object.keys(state.pending).length;
  if (left) lines.push(`_${left} more will be in next week's list._`, '');
  lines.push('<sub>Found by the College film finder (weekly). Wrestlers are set in scripts/college.mjs.</sub>');
  state.lastIssue = now.toISOString().slice(0, 10);
  saveState(state);
  fs.writeFileSync(ISSUE_OUT, lines.join('\n') + '\n');
  console.log(`Issue written with ${shown} matches.`);
}

function apply(eventPath) {
  const ev = JSON.parse(fs.readFileSync(eventPath, 'utf8'));
  const body = (ev.issue && ev.issue.body) || '';
  const state = loadState(), film = loadFilm(), have = filmUrls(film);
  const ticked = [], unticked = [];
  const override = {};
  for (const m of body.matchAll(/^\s*[-*] \[( |x|X)\] (.*?)<!-- yt:([A-Za-z0-9_-]{11}) -->(.*)$/gm)) {
    (m[1] === ' ' ? unticked : ticked).push(m[3]);
    const all = [...(m[2] + ' ' + m[4]).matchAll(/@\s*((?:\d{1,2}:)?\d{1,2}:\d{2})\b/g)];
    if (all.length) override[m[3]] = toSeconds(all[all.length - 1][1]);
  }
  const added = [];
  for (const id of ticked) {
    const c = state.proposed[id] || state.pending[id];
    if (!c) continue;
    if (!have.has(id)) {
      for (const key of c.w) {
        const w = WRESTLERS.find(x => x.key === key); if (!w) continue;
        let e = film.find(x => x.title === w.name);
        if (!e) { e = { title: w.name, videos: [] }; film.push(e); }
        const v = { title: cleanTitle(c.title, c.w), url: `https://youtu.be/${id}`, date: fmtDate(c.published), note: c.channel };
        const st = override[id] ?? (c.starts || {})[key];
        if (st != null) v.start = hms(st);
        if (c.dual) v.note = c.channel + ' · full dual';
        if (!c.embeddable) v.newtab = true;
        e.videos.push(v);
        e.videos.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
        added.push(`${w.name}: ${v.title}`);
      }
      have.add(id);
    }
    state.seen[id] = 'added'; delete state.proposed[id]; delete state.pending[id];
  }
  for (const id of unticked) { state.seen[id] = 'skipped'; delete state.proposed[id]; delete state.pending[id]; }
  const errs = validate(film);
  if (errs.length) { fs.writeFileSync(RESULT_OUT, '❌ Could not save: ' + errs.join('; ') + '\n'); process.exit(1); }
  fs.writeFileSync(DATA, render(film));
  saveState(state);
  const msg = added.length
    ? `✅ Added ${added.length} match${added.length === 1 ? '' : 'es'} to the College Film tab:\n${added.map(a => '- ' + a).join('\n')}\n`
    : '✅ Nothing ticked, so nothing was added.\n';
  fs.writeFileSync(RESULT_OUT, msg + (unticked.length ? `\n${unticked.length} unticked match${unticked.length === 1 ? '' : 'es'} won't be suggested again.\n` : '') + (added.length ? '\nThe site updates in about a minute.\n' : ''));
  console.log(fs.readFileSync(RESULT_OUT, 'utf8'));
  if (!added.length) process.exitCode = 3; // nothing to commit for college.js (state still changes)
}

function check() {
  const film = loadFilm();
  const errs = validate(film);
  if (errs.length) { console.error(errs.join('\n')); process.exit(1); }
  const out = render(film);
  if (process.argv.includes('--write')) fs.writeFileSync(DATA, out);
  console.log(`college.js OK: ${film.length} wrestlers, ${film.reduce((n, e) => n + e.videos.length, 0)} videos.`);
}

const [cmd, arg] = process.argv.slice(2);
if (import.meta.url === `file://${process.argv[1]}`) {
  if (cmd === 'find') await find();
  else if (cmd === 'issue') issue(process.argv.includes('--force') || process.env.FORCE_ISSUE === 'true');
  else if (cmd === 'apply') apply(arg);
  else if (cmd === 'check') check();
  else { console.error('usage: college.mjs find | issue [--force] | apply <event.json> | check [--write]'); process.exit(2); }
}
