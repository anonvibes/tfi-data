// Runs on relic (home server), monthly from ~/bin/tfi-youtube: turns the approved channels' upload lists (written by
// yt-dlp) into youtube.json, the list of Telugu films that their rights holders put up in full on YouTube for free.
// TFI Movies (tfi-movies.vercel.app) reads that file: the "Free on YouTube" catalog, the YouTube streams, and the
// Telugu Blockbusters catalogs (a film here counts as watchable).
//
// Usage: TMDB_API_KEY=… node youtube.mjs <uploads dir> [suggestions.jsonl]
//   <uploads dir>/<channel id>.jsonl: the channel's uploads, newest first (yt-dlp --flat-playlist -j: id, duration, title)
//   suggestions.jsonl: a YouTube search for Telugu full movies (yt-dlp --flat-playlist -j: channel_id, channel, duration, title)
//   TMDB_API_KEY: a read-only TMDB v3 key (reads public data only)
// Reads youtube-channels.json, youtube-seen.json (what each video turned out to be, so it is looked up on TMDB only
// once) and the previous youtube.json (when each video was first listed). Writes youtube.json and youtube-seen.json.
// Only Telugu originals (TMDB original language "te") and only videos of 90 minutes or more are used; a video that
// could be more than one film goes to "review", never into the catalog.
import { readFileSync, writeFileSync, existsSync } from "node:fs";

const [uploadsDir, suggestionsFile] = process.argv.slice(2);
const KEY = (process.env.TMDB_API_KEY || "").trim();
if (!uploadsDir || !KEY) { console.error("usage: TMDB_API_KEY=… node youtube.mjs <uploads dir> [suggestions.jsonl]"); process.exit(2); }
const MIN_SECONDS = 90 * 60;
const today = new Date().toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const channelFile = JSON.parse(readFileSync(new URL("./youtube-channels.json", import.meta.url), "utf8"));
const channels = channelFile.channels;
// TMDB films never to match (dubbed films, or another film of the same name), checked by hand
const NOT_THESE = new Set((channelFile.not_these_films || []).map((x) => x.tmdb));
// Videos sorted out by hand (same-name films): video id -> TMDB id, or null for "not a film we list" (e.g. dubbed)
const PINNED = new Map((channelFile.pinned_videos || []).map((x) => [x.video, x.tmdb]));
const outPath = new URL("./youtube.json", import.meta.url);
const seenPath = new URL("./youtube-seen.json", import.meta.url);
const prev = existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : { films: [] };
// video id -> { tmdb } (matched) or { no: "why" } (looked up on TMDB, not a Telugu film), kept between runs
const seen = existsSync(seenPath) ? JSON.parse(readFileSync(seenPath, "utf8")) : {};
const added = new Map(); // video id -> date first listed
for (const f of prev.films || []) for (const v of f.videos) added.set(v.id, v.added);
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

// The year of an actor's first film as cast on TMDB (null when not found), once per name
const careers = new Map();
function careerStart(name) {
  if (!careers.has(name)) careers.set(name, (async () => {
    const p = (await tmdb("/search/person", { query: name }))?.results?.find((x) => x.known_for_department === "Acting");
    if (!p) return null;
    const years = ((await tmdb(`/person/${p.id}/movie_credits`))?.cast || [])
      .map((c) => Number((c.release_date || "").slice(0, 4))).filter((v) => v > 1900);
    return years.length ? Math.min(...years) : null;
  })());
  return careers.get(name);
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
  if (!te.length) return { looked: true, no: `no Telugu film "${name}"${year ? ` (${year})` : ""}` };
  // The runtime has to fit (an upload may be trimmed a little, never much longer), and when the video's title names
  // actors ("| Suriya, Anushka |"), one of them has to be in the film's cast: a dubbed film with the same Telugu name
  // as an old Telugu film is not that film.
  const named = video.title.split(/\s*(?:\|\||\||｜|\s-\s|–|—)\s*/).slice(1).flatMap((s) => s.split(/\s*,\s*|\s+&\s+/))
    .map((a) => a.trim()).filter((a) => a && !/telugu|movie|video|volga|balaji|full|latest|new|hd|4k/i.test(a) && norm(a).length >= 4);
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
  const videos = existsSync(file) ? jsonl(file).map((j) => ({ id: j.id, seconds: Number(j.duration) || 0, title: String(j.title || "") }))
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
    let m = PINNED.has(v.id) ? null : seen[v.id];
    if (m?.tmdb && NOT_THESE.has(m.tmdb.id)) m = null; // look it up again without that film
    if (!m) {
      m = await match(v);
      if (m.looked) { stats.new_lookups++; if (!m.review) seen[v.id] = m.tmdb ? { tmdb: m.tmdb } : { no: m.no }; }
    }
    if (m.review) { review.push({ video: v.id, channel: ch.name, title: v.title, could_be: m.review }); continue; }
    if (!m.tmdb) continue;
    stats.matched++;
    const f = films.get(m.tmdb.id) || { ...m.tmdb, videos: [] };
    if (!added.has(v.id)) added.set(v.id, today);
    if (!f.videos.some((x) => x.id === v.id)) f.videos.push({ id: v.id, channel: ch.name, seconds: v.seconds, added: added.get(v.id) });
    films.set(m.tmdb.id, f);
    rank.set(m.tmdb.id, Math.min(rank.get(m.tmdb.id) ?? Infinity, i));
  }
}

// Newest first: a film is as new as its newest upload. Within a film, the upload from the top-tier channel first.
const tierOf = Object.fromEntries(channels.map((c) => [c.name, c.tier]));
// Years TMDB doesn't give (no release date), found by hand: youtube-channels.json "film_years" { tmdb id: { year } }
const list = [...films.values()].map((f) => ({ ...f, year: f.year || channelFile.film_years?.[f.id]?.year || null }))
  .map((f) => ({ ...f, videos: f.videos.sort((a, b) => tierOf[a.channel] - tierOf[b.channel] || b.added.localeCompare(a.added)) }))
  .map((f) => ({ ...f, added: f.videos.map((v) => v.added).sort().pop() }))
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

// Films TMDB doesn't have, checked by hand (youtube-own.json): the addon gives them their own page. An upload that a
// channel no longer lists (when that channel was read this time) is dropped; a film with no upload left is left out.
const ownFile = new URL("./youtube-own.json", import.meta.url);
const own = (existsSync(ownFile) ? JSON.parse(readFileSync(ownFile, "utf8")).films : []).map((f) => {
  const was = (prev.own || []).find((p) => p.slug === f.slug);
  const videos = f.videos.filter((v) => !readChannels.has(v.channel) || allListed.has(v.id));
  return { ...f, videos, added: was?.added || today };
}).filter((f) => f.videos.length);
stats.own = own.length;

writeFileSync(outPath, JSON.stringify({ updated: today, stats: { ...stats, films: list.length, listed }, films: list, own, review, suggested_channels: suggested, vanished, kept_from_last_month: kept }, null, 1) + "\n");
writeFileSync(seenPath, JSON.stringify(seen) + "\n");
console.log(JSON.stringify({ ...stats, films: list.length, review: review.length, suggested: suggested.length, vanished, kept }));
