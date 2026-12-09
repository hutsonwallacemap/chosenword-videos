// Builds videos.json, the list of short videos the Chosen Word app plays.
//
// Reads every channel in channels.json with the YouTube Data API and keeps the
// Shorts that may be embedded in other apps, most viewed first. Run by GitHub Actions every hour
// (update-videos.yml); needs the secret YT_API_KEY.
//
//   YT_API_KEY=... node update-videos.mjs
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

// Where the mp4 files of this repository are served from (a CDN in front of GitHub)
const MP4_BASE = 'https://cdn.jsdelivr.net/gh/hutsonwallacemap/chosenword-videos@main/mp4/';

const KEY = process.env.YT_API_KEY;
if (!KEY) {
  console.error('Missing YT_API_KEY');
  process.exit(1);
}
const API = 'https://www.googleapis.com/youtube/v3';
const MAX_PER_CHANNEL = 500;

const get = async (path, params) => {
  const url = `${API}/${path}?${new URLSearchParams({ ...params, key: KEY })}`;
  const res = await fetch(url);
  const body = await res.json();
  if (!res.ok) throw new Error(`${path}: ${body?.error?.message || res.status}`);
  return body;
};

// "@handle" or "UC..." -> channel id
const channelId = async (channel) => {
  if (/^UC[\w-]{22}$/.test(channel)) return channel;
  const body = await get('channels', { part: 'id', forHandle: channel.replace(/^@?/, '@') });
  const id = body.items?.[0]?.id;
  if (!id) throw new Error(`Channel not found: ${channel}`);
  return id;
};

// Every video in a playlist (newest first), up to MAX_PER_CHANNEL
const playlistVideos = async (playlistId) => {
  const out = [];
  let pageToken;
  do {
    const body = await get('playlistItems', { part: 'snippet', playlistId, maxResults: '50', ...(pageToken ? { pageToken } : {}) });
    for (const item of body.items || []) {
      const s = item.snippet;
      const id = s?.resourceId?.videoId;
      if (id && s.title !== 'Private video' && s.title !== 'Deleted video') {
        out.push({ id, title: s.title, description: s.description || '', publishedAt: s.publishedAt, channel: s.videoOwnerChannelTitle || s.channelTitle || '' });
      }
    }
    pageToken = body.nextPageToken;
  } while (pageToken && out.length < MAX_PER_CHANNEL);
  return out;
};

// A channel's newest videos: the Shorts playlist ("UUSH" + id) AND the newest uploads
// ("UU" + id), joined. YouTube is slow to put a new video in the Shorts playlist (and leaves
// out some), so reading only that list made new videos show up late or never.
// Long videos are dropped later, by their length.
const channelShorts = async (id) => {
  const lists = [];
  try { lists.push(await playlistVideos(`UUSH${id.slice(2)}`)); } catch (e) {}
  try { lists.push((await playlistVideos(`UU${id.slice(2)}`)).slice(0, 200)); } catch (e) {}
  const seen = new Set();
  return lists.flat().filter(v => !seen.has(v.id) && seen.add(v.id));
};

// "PT1M5S" -> 65 seconds
const seconds = (iso) => {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso || '');
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : Infinity;
};
const MAX_SECONDS = 185; // a Short is at most 3 minutes

// View counts are rounded (2 significant figures: 1234 -> 1200), so the file
// only changes when a video's views really grow, not on every hourly run
const roundViews = (n) => {
  if (!n || n < 100) return n || 0;
  const step = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.round(n / step) * step;
};

// Only public videos that other apps are allowed to play, with their view counts
// (the same request, so no extra API quota)
const playable = async (videos) => {
  const views = new Map();
  const dropped = []; // why a video is not in the app (shown in the job log)
  for (let i = 0; i < videos.length; i += 50) {
    const ids = videos.slice(i, i + 50).map(v => v.id).join(',');
    const body = await get('videos', { part: 'status,statistics,contentDetails', id: ids });
    for (const v of body.items || []) {
      const title = (videos.find(x => x.id === v.id)?.title || v.id).slice(0, 50);
      if (v.status?.privacyStatus !== 'public') dropped.push(`${title}: not public (${v.status?.privacyStatus}). Set it to Public in YouTube Studio.`);
      else if (!v.status?.embeddable) dropped.push(`${title}: embedding is off. Turn on "Allow embedding" in YouTube Studio.`);
      else if (v.status?.madeForKids) dropped.push(`${title}: marked "Made for kids" (YouTube does not let other apps play those).`);
      else if (seconds(v.contentDetails?.duration) > MAX_SECONDS) { /* a long video, not a Short: left out quietly */ }
      else views.set(v.id, roundViews(Number(v.statistics?.viewCount) || 0));
    }
  }
  for (const d of dropped) console.log(`  skipped  ${d}`);
  return videos.filter(v => views.has(v.id)).map(v => ({ ...v, views: views.get(v.id) }));
};

// "#hope #faith" in the description -> ['hope', 'faith'] (topic buttons in the app).
// \p{M} keeps Hindi vowel signs, so #मंदिर stays whole.
const hashtags = (text) =>
  [...new Set((text.match(/#[\p{L}\p{M}\p{N}_]+/gu) || []).map(t => t.slice(1).toLowerCase()))]
    .filter(t => t !== 'shorts')
    .slice(0, 6);

const channels = JSON.parse(await readFile(new URL('./channels.json', import.meta.url), 'utf8'));
const all = [];
for (const { lang, channel } of channels) {
  const id = await channelId(channel);
  const videos = await playable(await channelShorts(id));
  console.log(`${channel} (${lang}): ${videos.length} videos`);
  for (const v of videos) {
    const entry = { id: v.id, lang, title: v.title, channel: v.channel, views: v.views, publishedAt: v.publishedAt, tags: hashtags(`${v.title} ${v.description}`) };
    // mp4/<video id>.mp4 in this repository: the app plays it in its own player (instant start)
    if (existsSync(new URL(`./mp4/${v.id}.mp4`, import.meta.url))) entry.src = `${MP4_BASE}${v.id}.mp4`;
    all.push(entry);
  }
}
// New videos first (the last 14 days, newest on top), then the rest, most viewed first.
// (Most viewed first alone put a new video, with no views yet, at the very end of the feed.)
const FRESH_DAYS = 14;
const cutoff = new Date(Date.now() - FRESH_DAYS * 864e5).toISOString();
const isNew = (v) => (v.publishedAt || '') >= cutoff;
all.sort((a, b) => (isNew(b) - isNew(a))
  || (isNew(a) ? (b.publishedAt || '').localeCompare(a.publishedAt || '') : 0)
  || (b.views - a.views) || (b.publishedAt || '').localeCompare(a.publishedAt || ''));

const file = new URL('./videos.json', import.meta.url);
const next = JSON.stringify({ updatedAt: new Date().toISOString(), videos: all }, null, 1);
// Same videos as last time: leave the file alone so no empty commit is made
const previous = await readFile(file, 'utf8').catch(() => '');
const sameVideos = previous && JSON.stringify(JSON.parse(previous).videos) === JSON.stringify(all);
if (!sameVideos) await writeFile(file, next + '\n');
console.log(sameVideos ? 'No change' : `Wrote ${all.length} videos`);
