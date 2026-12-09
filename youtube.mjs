// Runs on relic (home server), monthly from ~/bin/tfi-youtube: turns the approved channels' upload lists (written by
// yt-dlp) into youtube.json, the list of Telugu films that their rights holders put up in full on YouTube for free.
// TFI Movies (tfi-movies.vercel.app) reads that file: the "Free on YouTube" catalog, the YouTube streams, and the
// Telugu Blockbusters catalogs (a film here counts as watchable).
//
// Usage: TMDB_API_KEY=… node youtube.mjs <uploads dir> [suggestions.jsonl]
//   <uploads dir>/<channel id>.jsonl: the channel's uploads, newest first (yt-dlp --flat-playlist -j: id, duration, title)
//   suggestions.jsonl: a YouTube search for Telugu full movies (yt-dlp --flat-playlist -j: channel_id, channel, duration, title)
//   TMDB_API_KEY: a read-only TMDB v3 key (reads public data only)
// Reads youtube-channels.json, youtube-films.json (the user's hand decisions), youtube-seen.json (what each video turned out to be, so it is looked up on TMDB only
// once) and the previous youtube.json (when each video was first listed). Writes youtube.json and youtube-seen.json.
// Only Telugu originals (TMDB original language "te") and only videos of 90 minutes or more are used; a video that
// could be more than one film, or that looks like a film but matches none, goes to "review", never into the catalog.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const [uploadsDir, suggestionsFile] = process.argv.slice(2);
const KEY = (process.env.TMDB_API_KEY || "").trim();
if (!uploadsDir || !KEY) { console.error("usage: TMDB_API_KEY=… node youtube.mjs <uploads dir> [suggestions.jsonl]"); process.exit(2); }
const MIN_SECONDS = 90 * 60;
const today = new Date().toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const channelFile = JSON.parse(readFileSync(new URL("./youtube-channels.json", import.meta.url), "utf8"));
const channels = channelFile.channels;
// The user's hand decisions (youtube-films.json): per video { tmdb } (this film), { own: { title, year, cast } } (a
// film TMDB doesn't have: our own page) or { out } (not a film we list); TMDB films never to match (dubbed films, or
// another film of the same name); years for TMDB films that have no date.
const handFile = JSON.parse(readFileSync(new URL("./youtube-films.json", import.meta.url), "utf8"));
const HAND = new Map(Object.entries(handFile.videos || {}));
const NOT_THESE = new Set((handFile.not_these_films || []).map((x) => x.tmdb));
// Videos placed by hand: video id -> TMDB id, or null for "not listed" (left out, or own page: handled below)
const PINNED = new Map([...HAND].map(([v, d]) => [v, d.tmdb || null]));
const FILM_YEARS = handFile.film_years || {};
const outPath = new URL("./youtube.json", import.meta.url);
const seenPath = new URL("./youtube-seen.json", import.meta.url);
const prev = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : { films: [] };
// video id -> { tmdb } (matched) or { no: "why" } (looked up on TMDB, not a Telugu film), kept between runs
const seen = existsSync(seenPath) ? JSON.parse(readFileSync(seenPath, "utf8")) : {};
const added = new Map(); // video id -> date first listed
const lastViews = new Map(); // video id -> last known views (a listing entry sometimes has none)
for (const f of [...(prev.films || []), ...(prev.own || [])]) for (const v of f.videos) { if (v.added) added.set(v.id, v.added); if (v.views != null) lastViews.set(v.id, v.views); }
const jsonl = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

async function tmdb(path, params = {}) {
  const u = new URL(`https://api.themoviedb.org/3${path}`);
  u.searchParams.set("api_key", KEY);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  for (let i = 0; ; i++) {
    const r = await fetch(u, { signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (r && r.ok) return r.json();
    if (r && r.status === 404) return null;
    if (i >= 3) throw new Error(`TMDB ${r ? r.status : "no answer"} on ${path}`);
    await sleep(1500 * (i + 1));
  }
}

// "Happy Days Telugu Full Movie | Varun Sandesh, Tamannah | Sekhar Kammula" -> { name: "Happy Days", year: null }
const NOT_ORIGINAL = /\b(dubbed|hindi|tamil|kannada|malayalam|english|bhojpuri|marathi|bengali|version)\b/i;
const NOT_A_FILM = /\b(scenes?|songs?|jukebox|trailer|teaser|back to back|making|interview|climax|serial|episode|part \d)\b/i;
export function parseTitle(t) {
  let name = t.split(/\s*(?:\|\||\||｜|\s-\s|–|—|:\s|#)\s*/)[0];
  // The film's year: in brackets, or in the name part ("| 2026 New South Movies" further on is the upload's, not the film's).
  const year = (t.match(/\((19[3-9]\d|20[0-4]\d)\)/) || name.match(/\b(19[3-9]\d|20[0-4]\d)\b/) || [])[1];
  const clean = (s) => s.replace(/(^|\s)&(?=\s|$)/g, " ").replace(/[^\p{L}\p{N}.'&/ ]+/gu, " ").replace(/\s+/g, " ").trim();
  name = clean(name.replace(/\((?:19|20)\d\d\)|\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\b(telugu|full|length|movie|movies|film|hd|4k|1080p|720p|super ?hit|blockbuster|latest|new|exclusive|online|watch|free|with english subtitles|eng subs?|subtitles?)\b/gi, " "));
  // also without genre words ("Dark Night Horror Thriller"), tried only when the name as it is finds no film ("Love Story")
  const alt = clean(name.replace(/\b(old|classic|horror|thriller|action|love|romantic|comedy|family|drama|entertainer|crime|suspense|emotional|south|indian)\b/gi, " "));
  return { name, alt: alt !== name ? alt : null, year: year ? Number(year) : null };
}
// Telugu names are spelt many ways in English: "Yudham" / "Yuddhamu", "Gowri" / "Gouri". Each word: th->t, dh->d,
// w->v, ov->ou, ee->i, oo->u, doubled letters once (aa->a), and a final "u" dropped.
const norm = (s) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9 ]/g, "").split(/\s+/)
  .map((w) => w.replace(/th/g, "t").replace(/dh/g, "d").replace(/w/g, "v").replace(/ov/g, "ou").replace(/ee/g, "i").replace(/oo/g, "u")
    .replace(/([a-z])\1+/g, "$1").replace(/(.{3,})u$/, "$1")).join("");

// An actor's films as cast on TMDB ([] when not found), once per name
const careers = new Map();
function filmsOf(name) {
  if (!careers.has(name)) careers.set(name, (async () => {
    const p = (await tmdb("/search/person", { query: name }))?.results?.find((x) => x.known_for_department === "Acting");
    return p ? (await tmdb(`/person/${p.id}/movie_credits`))?.cast || [] : [];
  })());
  return careers.get(name);
}
// The year of an actor's first film (null when not found)
async function careerStart(name) {
  const years = (await filmsOf(name)).map((c) => Number((c.release_date || "").slice(0, 4))).filter((v) => v > 1900);
  return years.length ? Math.min(...years) : null;
}

// How many letters two names differ by (insert, drop or change one letter)
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}
// The same name spelt a little differently: same number of words, same numbers, at most 1 letter off (2 in a long name),
// and never for short names ("Raja" / "Raju" are different films).
const wordsOf = (s) => String(s || "").replace(/[^\p{L}\p{N} ]+/gu, " ").trim().split(/\s+/);
const digits = (s) => (String(s || "").match(/\d+/g) || []).join(",");
function nearlySame(a, b) {
  if (!a || !b || wordsOf(a).length !== wordsOf(b).length || digits(a) !== digits(b)) return false;
  const x = norm(a), y = norm(b);
  return Math.min(x.length, y.length) >= 6 && distance(x, y) <= (x.length >= 12 ? 2 : 1);
}
// The actors a video's description names, for videos whose title names none: a "Cast: A, B & C" or "Starring - A, B"
// line. Read from the public watch page (only for videos no film was found for, and remembered with the result).
const CAST_LINE = /^\s*(?:star\s*cast|cast(?:ing)?|starring|stars|actors?|artists?|hero(?:ine)?)\s*(?:&[^:\-–]*)?\s*[:\-–]+\s*(.+)$/i;
export function castFromDescription(text) {
  const out = [];
  for (const line of String(text || "").split(/\n/)) {
    const m = line.match(CAST_LINE);
    if (!m) continue;
    for (const a of m[1].split(/\s*(?:,|&|\band\b|\||\/)\s*/i)) {
      const name = a.replace(/\b(?:among others|and others|etc)\b.*$/i, "").replace(/\(.*?\)|[#@*"]/g, " ").replace(/\s+/g, " ").trim();
      if (name && name.split(" ").length <= 4 && norm(name).length >= 4 && !out.includes(name)) out.push(name);
    }
  }
  return out.slice(0, 6);
}
// null when the page could not be read: YouTube limits many page reads from one address (a redirect to
// google.com/sorry), so after the first refusal no more pages are read this run, and those videos are not remembered.
let youtubeRefused = false;
async function descriptionActors(id) {
  if (youtubeRefused) return null;
  await sleep(2000);
  const r = await fetch(`https://www.youtube.com/watch?v=${id}`, { headers: { "user-agent": "Mozilla/5.0", "accept-language": "en" },
    redirect: "manual", signal: AbortSignal.timeout(20000) }).catch(() => null);
  const page = r && r.status === 200 ? await r.text().catch(() => "") : "";
  const m = page.match(/"shortDescription":("(?:[^"\\]|\\.)*")/);
  if (!m) { if (!page.includes('"videoDetails"')) youtubeRefused = true; return page ? [] : null; }
  try { return castFromDescription(JSON.parse(m[1])); } catch { return []; }
}

// TMDB's search finds nothing when the name is spelt differently enough ("Anthapuram" on YouTube is "Anthahpuram" on
// TMDB): look in the films of the actors the video names for a Telugu film of nearly the same name, of the right year
// (when the video gives one) and runtime. Never added by itself: these go to "review" for the user to check and pin.
async function spelledDifferently(video, names, year, named) {
  // also the name without the actors' names in it ("Nagarjuna Criminal" is "Criminal")
  const actorWords = new Set(named.flatMap((n) => n.split(/\s+/)).map(norm).filter((w) => w.length >= 3));
  for (const n of [...names]) {
    const bare = n.split(" ").filter((w) => !actorWords.has(norm(w)) && !/^l+$/i.test(w)).join(" ");
    if (bare && !names.includes(bare)) names.push(bare);
  }
  const found = new Map();
  for (const a of named.slice(0, 4)) for (const c of await filmsOf(a)) {
    const y = Number((c.release_date || "").slice(0, 4));
    if (c.original_language !== "te" || NOT_THESE.has(c.id) || (year && y && Math.abs(y - year) > 1)) continue;
    if (names.some((n) => nearlySame(n, c.title) || nearlySame(n, c.original_title))) found.set(c.id, c);
  }
  const out = [];
  for (const c of [...found.values()].slice(0, 4)) {
    const d = await tmdb(`/movie/${c.id}`);
    if (!d) continue;
    const rt = (d.runtime || 0) * 60;
    if (rt && (video.seconds < rt * 0.75 || video.seconds > rt + 25 * 60)) continue;
    out.push(`${d.title} (${Number((d.release_date || "").slice(0, 4)) || "?"}) tmdb ${d.id}, spelt differently`);
  }
  return out;
}

// One video -> { tmdb } | { review: [...] } | { no: "why" }; `looked` when TMDB was asked (only those are remembered)
async function match(video) {
  if (PINNED.has(video.id)) {
    const id = PINNED.get(video.id), d = id && await tmdb(`/movie/${id}`);
    if (!d) return { no: "pinned: not listed" };
    return { tmdb: { id: d.id, title: d.title, year: Number((d.release_date || "").slice(0, 4)) || null, poster: d.poster_path || null,
      imdb: /^tt\d+$/.test(d.imdb_id || "") ? d.imdb_id : null } };
  }
  if (video.seconds < MIN_SECONDS) return { no: "short" };
  if (NOT_ORIGINAL.test(video.title)) return { no: "dubbed or other language" };
  if (NOT_A_FILM.test(video.title)) return { no: "not a full film" };
  const { name: asIs, alt, year } = parseTitle(video.title);
  if (asIs.length < 2) return { no: "no title" };
  // the actors the video's title names ("| Suriya, Anushka |")
  const named = video.title.split(/\s*(?:\|\||\||｜|\s-\s|–|—)\s*/).slice(1).flatMap((s) => s.split(/\s*,\s*|\s+&\s+/))
    .map((a) => a.trim()).filter((a) => a && !/telugu|movie|video|volga|balaji|full|latest|new|hd|4k/i.test(a) && norm(a).length >= 4);
  let te = [], name = asIs;
  // Last try: the name without its last word, as TMDB finds nothing when one word is spelt differently ("Sri
  // Krishnarjuna Yudham" finds nothing; "Sri Krishnarjuna" finds "Sri Krishnarjuna Yuddhamu"). The title still has to be the same.
  const words = asIs.split(" "), shorter = words.length >= 2 ? words.slice(0, -1).join(" ") : null;
  for (const [q, want] of [[asIs, asIs], [alt, alt], [shorter, asIs]].filter(([x]) => x && x.length >= 2)) {
    const r = await tmdb("/search/movie", { query: q, ...(year ? { year } : {}) });
    // the same title, or its part before a colon ("Baahubali 2" is "Baahubali 2: The Conclusion")
    const same = (t) => !!t && (norm(t) === norm(want) || norm(t.split(/\s*[:–]\s*/)[0]) === norm(want));
    // TMDB marks some old Telugu films English or no language ("Bhale Rangadu" 1969): they count only when the cast confirms it (below)
    te = (r?.results || []).filter((m) => ["te", "en", "xx", ""].includes(m.original_language || "") && (same(m.title) || same(m.original_title)))
      .map((m) => ({ ...m, needCast: m.original_language !== "te" }));
    name = want;
    if (te.length) break;
  }
  if (!te.length) {
    // the actors the title names, or else the ones its description names
    const who = named.length ? named : await descriptionActors(video.id);
    // description not readable this run: not remembered, so it is tried again next month
    if (who === null) return { no: "description not read" };
    const near = who.length ? await spelledDifferently(video, [asIs, alt].filter(Boolean), year, who) : [];
    if (near.length) return { looked: true, review: near };
    return { looked: true, no: `no Telugu film "${name}"${year ? ` (${year})` : ""}` };
  }
  // The runtime has to fit (an upload may be trimmed a little, never much longer), and when the video's title names
  // actors ("| Suriya, Anushka |"), one of them has to be in the film's cast: a dubbed film with the same Telugu name
  // as an old Telugu film is not that film.
  const actors = named.map(norm);
  const fits = [];
  for (const m of te.filter((x) => !NOT_THESE.has(x.id)).slice(0, 4)) {
    const d = await tmdb(`/movie/${m.id}`, { append_to_response: "credits" });
    if (!d) continue;
    const rt = (d.runtime || 0) * 60;
    if (rt && (video.seconds < rt * 0.75 || video.seconds > rt + 25 * 60)) continue;
    const cast = (d.credits?.cast || []).slice(0, 15).map((c) => norm(c.name)).filter((c) => c.length >= 4);
    const castMatch = actors.filter((a) => cast.some((c) => c.includes(a) || a.includes(c))).length; // how many named actors are in it
    if (actors.length && cast.length && !castMatch) continue;
    // ...except a bare old entry (no cast on TMDB, before 1985): many old Telugu films are only that ("Bhale Rangadu" 1969,
    // English, US, no cast, no runtime), and an English film with the exact Telugu title of such an old film is unlikely.
    const y = Number((d.release_date || "").slice(0, 4));
    if (m.needCast && !castMatch && !(!cast.length && y && y < 1985)) continue;
    // A film with no cast on TMDB can't be checked by cast, so by era: no actor the video names may have started acting
    // more than 2 years after the film ("Preminchi Choodu | Rajendra Prasad" is not the 1965 film), and for a bare entry
    // at least one of them has to have been acting by then ("Iddaru Ammayilu | Chandini" is not the 1972 film).
    if (!cast.length && y && named.length) {
      const starts = (await Promise.all(named.slice(0, 4).map(careerStart))).filter(Boolean);
      if (starts.some((s) => s > y + 2)) continue;
      if (m.needCast && !starts.some((s) => s <= y + 1)) continue;
    }
    fits.push({ id: d.id, title: d.title, year: Number((d.release_date || "").slice(0, 4)) || null, poster: d.poster_path || null,
      imdb: /^tt\d+$/.test(d.imdb_id || "") ? d.imdb_id : null, castMatch });
  }
  if (!fits.length) return { looked: true, no: "runtime or cast doesn't fit" };
  // Several films of that name: the one sharing clearly the most actors the video names wins ("Raja | Venkatesh" is
  // 1999; both "Aha Naa Pellanta" films have Brahmanandam, only the 1987 one Rajendra Prasad).
  const best = Math.max(...fits.map((f) => f.castMatch)), top = fits.filter((f) => f.castMatch === best);
  const pick = fits.length === 1 ? fits[0] : best > 0 && top.length === 1 ? top[0] : year ? fits[0] : null;
  if (!pick) return { looked: true, review: fits.map((f) => `${f.title} (${f.year}) tmdb ${f.id}`) };
  const { castMatch: _c, ...film } = pick;
  return { looked: true, tmdb: film };
}

const films = new Map(); // tmdb id -> film
const ownVideos = []; // videos the user gave our own page: { title, year, cast, slug?, video }
const review = [], kept = [], listed = {}, stats = { channels: 0, videos: 0, full_length: 0, matched: 0, new_lookups: 0 };
// A listing far shorter than last month's means yt-dlp was blocked or cut off, not that the channel deleted its
// films: that channel's films from last month are kept as they were, and the message says so.
const keepLastMonth = (ch, why) => {
  kept.push(`${ch.name}: ${why}`);
  listed[ch.id] = prev.stats?.listed?.[ch.id] || 0;
  for (const f of prev.films || []) for (const v of f.videos) if (v.channel === ch.name) {
    const film = films.get(f.id) || { id: f.id, title: f.title, year: f.year, poster: f.poster, imdb: f.imdb, videos: [] };
    if (!film.videos.some((x) => x.id === v.id)) film.videos.push(v);
    films.set(f.id, film);
  }
};
// A channel lists its newest upload first, and yt-dlp gives no upload dates: a film found on the same day as others
// is placed by how near the top of its channel it is (so a first run is not A-Z).
const rank = new Map();
const readChannels = new Set(), allListed = new Set(); // channels read this time, and every video they list
for (const ch of channels) {
  const file = `${uploadsDir}/${ch.id}.jsonl`;
  const videos = existsSync(file) ? jsonl(file).map((j) => ({ id: j.id, seconds: Number(j.duration) || 0, title: String(j.title || ""),
      views: Number.isFinite(j.view_count) ? j.view_count : lastViews.get(j.id) ?? null }))
    .filter(function (v) { return /^[A-Za-z0-9_-]{11}$/.test(v.id) && !this.has(v.id) && !!this.add(v.id); }, new Set()) : []; // 2 playlists may share videos
  const before = prev.stats?.listed?.[ch.id] || 0;
  if (!videos.length || videos.length < before * 0.5) { keepLastMonth(ch, `listed ${videos.length} videos (last month ${before}), kept last month's films`); continue; }
  listed[ch.id] = videos.length;
  readChannels.add(ch.name);
  for (const v of videos) allListed.add(v.id);
  stats.channels++;
  stats.videos += videos.length;
  for (const [i, v] of videos.entries()) {
    if (v.seconds >= MIN_SECONDS) stats.full_length++;
    const own = HAND.get(v.id)?.own;
    if (own) { ownVideos.push({ ...own, video: { id: v.id, channel: ch.name, seconds: v.seconds, views: v.views } }); continue; }
    let m = PINNED.has(v.id) ? null : seen[v.id];
    if (m?.tmdb && NOT_THESE.has(m.tmdb.id)) m = null; // look it up again without that film
    if (!m) {
      m = await match(v);
      if (m.looked) { m.fresh = true; stats.new_lookups++; if (!m.review) seen[v.id] = m.tmdb ? { tmdb: m.tmdb } : { no: m.no }; }
    }
    if (m.review) { review.push({ video: v.id, channel: ch.name, title: v.title, seconds: v.seconds, views: v.views, could_be: m.review }); continue; }
    // Looked up this run, looks like a film, but no Telugu film fits: the user decides (TMDB film, own page or leave out)
    if (m.fresh && !m.tmdb && /^(no Telugu film|runtime or cast)/.test(m.no || "")) {
      review.push({ video: v.id, channel: ch.name, title: v.title, seconds: v.seconds, views: v.views, could_be: [], why: m.no });
      continue;
    }
    if (!m.tmdb) continue;
    stats.matched++;
    const f = films.get(m.tmdb.id) || { ...m.tmdb, videos: [] };
    if (!added.has(v.id)) added.set(v.id, today);
    if (!f.videos.some((x) => x.id === v.id)) f.videos.push({ id: v.id, channel: ch.name, seconds: v.seconds, added: added.get(v.id), views: v.views });
    films.set(m.tmdb.id, f);
    rank.set(m.tmdb.id, Math.min(rank.get(m.tmdb.id) ?? Infinity, i));
  }
}

// Newest first: a film is as new as its newest upload. Within a film, the upload from the top-tier channel first.
const tierOf = Object.fromEntries(channels.map((c) => [c.name, c.tier]));
// Years TMDB doesn't give (no release date), found by hand: youtube-films.json "film_years" { tmdb id: { year } }
// A film's views: its most-watched upload (the addon orders each decade by this).
const mostViews = (vs) => { const n = vs.map((v) => v.views).filter((x) => x != null); return n.length ? Math.max(...n) : null; };
const list = [...films.values()].map((f) => ({ ...f, year: f.year || FILM_YEARS[f.id]?.year || null }))
  .map((f) => ({ ...f, videos: f.videos.sort((a, b) => tierOf[a.channel] - tierOf[b.channel] || b.added.localeCompare(a.added)) }))
  .map((f) => ({ ...f, added: f.videos.map((v) => v.added).sort().pop(), views: mostViews(f.videos) }))
  .sort((a, b) => b.added.localeCompare(a.added) || (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || a.title.localeCompare(b.title));

// Channels to suggest: not approved, with 3 or more full-length uploads in the search for Telugu full movies.
let suggested = [];
if (suggestionsFile && existsSync(suggestionsFile)) {
  const approved = new Set(channels.map((c) => c.id)), count = new Map();
  for (const j of jsonl(suggestionsFile)) {
    const id = j.channel_id, title = String(j.title || "");
    if (!/^UC[\w-]{22}$/.test(id || "") || approved.has(id) || !(Number(j.duration) >= MIN_SECONDS) || NOT_ORIGINAL.test(title)) continue;
    const c = count.get(id) || { id, name: j.channel || j.uploader || "", full_movies_in_search: 0, sample: title };
    c.full_movies_in_search++;
    count.set(id, c);
  }
  suggested = [...count.values()].filter((c) => c.full_movies_in_search >= 3).sort((a, b) => b.full_movies_in_search - a.full_movies_in_search);
}

// A channel whose films mostly vanished since last month may have been re-uploading other people's films: say so.
const vanished = [];
for (const ch of channels) {
  const before = (prev.films || []).flatMap((f) => f.videos).filter((v) => v.channel === ch.name).length;
  const now = list.flatMap((f) => f.videos).filter((v) => v.channel === ch.name).length;
  if (before >= 5 && now < before * 0.5) vanished.push(`${ch.name}: ${before} -> ${now} films`);
}

// Films TMDB doesn't have, placed by hand (youtube-films.json { own }, with an IMDb id when IMDb has one): the addon gives them their own page,
// tfiyt:<slug>. Uploads of one film share its slug (title-year). A channel not read this time keeps last month's uploads.
const slugOf = (o) => o.slug || `${o.title}-${o.year || ""}`.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
const ownBySlug = new Map();
const addOwn = (o, video) => {
  const slug = slugOf(o), f = ownBySlug.get(slug) || { slug, title: o.title, year: o.year || null, cast: o.cast || [], ...(o.imdb ? { imdb: o.imdb } : {}), videos: [] };
  if (!f.videos.some((x) => x.id === video.id)) f.videos.push(video);
  ownBySlug.set(slug, f);
};
for (const { video, ...o } of ownVideos) addOwn(o, video);
for (const f of prev.own || []) for (const v of f.videos) {
  const o = HAND.get(v.id)?.own;
  if (o && !readChannels.has(v.channel)) addOwn(o, v);
}
const own = [...ownBySlug.values()].map((f) => {
  const was = (prev.own || []).find((p) => p.slug === f.slug);
  const videos = f.videos.map((v) => ({ ...v, added: added.get(v.id) || was?.added || today }))
    .sort((x, y) => tierOf[x.channel] - tierOf[y.channel]);
  return { ...f, videos, added: was?.added || today, views: mostViews(videos) };
});
stats.own = own.length;

writeFileSync(outPath, JSON.stringify({ updated: today, stats: { ...stats, films: list.length, listed }, films: list, own, review, suggested_channels: suggested, vanished, kept_from_last_month: kept }, null, 1) + "\n");
writeFileSync(seenPath, JSON.stringify(seen) + "\n");
console.log(JSON.stringify({ ...stats, films: list.length, review: review.length, suggested: suggested.length, vanished, kept }));
