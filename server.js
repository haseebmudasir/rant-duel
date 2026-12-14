'use strict';
/*
 * Rant Duel — server
 * Matches two strangers, runs the duel rounds, scores them, and relays chat.
 * Everything is kept in memory: restart the server and it all resets.
 */
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');
const BLOCKED_WORDS = require('./blocked-words');
const countriesTz = require('countries-and-timezones');
const SEED_RANTS = require('./seed-rants');

const PORT = process.env.PORT || 3000;
// TIME_SCALE=0.1 makes every round 10x shorter (handy while testing).
const SCALE = Number(process.env.TIME_SCALE) || 1;
// If the frontend is hosted on a different domain, set CLIENT_ORIGIN to it.
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || '*';
// Password for the private stats page at /stats. The page is off until this is set.
const STATS_KEY = process.env.STATS_KEY || '';

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: CLIENT_ORIGIN } });

app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor', express.static(path.join(__dirname, 'node_modules/html2canvas/dist')));
// Flag pictures (SVG). Emoji flags don't show on Windows, so we use images.
app.use('/flags', express.static(path.join(__dirname, 'node_modules/flag-icons/flags/4x3'), { maxAge: '7d' }));
app.get('/health', (req, res) => res.send('ok'));

// ---------- Settings ----------
const SECONDS = { vs: 4, rant: 180, judge: 60, chat: 300 };
const LIMITS = { name: 16, topic: 40, rant: 600, chat: 300, reason: 60 };
// Judgement: each player rates the other's suffering on a 1-5 scale.
const LEVELS = [1, 2, 3, 4, 5]; // worth 10, 20, 30, 40, 50 points
const REACTIONS = ['😭', '💀', '😂', '😤', '🤡', '🫡', '😱', '🙄'];
const REPORTS_TO_BAN = 3;
// Topics only people in Pakistan will get. Players outside Pakistan never get these
// at random, and are never matched into a duel on one.
const DESI_TOPICS = [
  'Load-shedding', 'Relatives at weddings', 'Rishta aunties', 'Careem & Bykea rides',
  'PTCL internet', 'Desi parents', 'Gas shortage in winter', 'Water tanker drama',
  'Petrol prices', 'Shaadi season', 'Traffic in Karachi & Lahore'
];
// Topics that work for everyone, anywhere.
const GLOBAL_TOPICS = [
  // Study & work
  'University life', 'Group projects', 'Exams', 'Online classes', 'Office life',
  'Job hunting', 'Interviews', 'Meetings that could be emails', 'My boss', 'Internships',
  // Everyday global
  'Monday mornings', 'Slow WiFi', 'My phone battery', 'Food delivery', 'Customer service',
  'Group chats', 'Neighbours', 'Siblings', 'Roommates', 'Situationships', 'Dating apps',
  'Being left on read', 'Public transport', 'Airports & flights', 'Gym people',
  'Spoilers', 'Bad haircuts', 'Software updates', 'Weather', 'Rent', 'Landlords',
  'Self-checkout machines', 'Autocorrect', 'People who walk slowly', 'Loud chewers'
];
// Used when a player picks "Random topic". Players can also type their own.
const TOPICS = DESI_TOPICS.concat(GLOBAL_TOPICS);
const desiTopicKeys = new Set(DESI_TOPICS.map((t) => t.toLowerCase()));
function isDesiTopic(t) { return !!t && desiTopicKeys.has(String(t).trim().toLowerCase()); }
// A desi topic only suits a player in Pakistan.
function topicSuits(topic, player) { return !isDesiTopic(topic) || player.data.desi; }
// Title the winner gets, from how their opponent rated their suffering.
const TITLES = {
  1: 'Living the Dream',
  2: 'Mildly Wronged',
  3: 'Professional Sufferer',
  4: 'Tragic Legend',
  5: 'Certified Most Suffering'
};
// Scoring: suffering rating from opponent (10-50) + bonuses (CAPS rage +10, speed +5, "!!!" +5).

// ---------- Country from the device's time zone (no IP lookup) ----------
function countryFromTimeZone(tz) {
  if (typeof tz !== 'string' || tz.length > 64) return null;
  try {
    const c = countriesTz.getCountryForTimezone(tz);
    if (!c) return null;
    const name = c.name.replace('United States of America', 'United States');
    return { code: c.id.toLowerCase(), name };
  } catch (e) {
    return null;
  }
}

// ---------- Text cleaning ----------
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const blockedRe = BLOCKED_WORDS.length
  ? new RegExp('\\b(' + BLOCKED_WORDS.map(escapeRe).join('|') + ')\\w*', 'gi')
  : null;

function clean(input, max) {
  let t = String(input == null ? '' : input)
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .trim()
    .slice(0, max);
  // Stop people moving strangers off-site or sharing personal details.
  t = t.replace(/https?:\/\/\S+|www\.\S+|\b[\w-]+\.(com|net|org|io|me|rocks|gg|xyz|pk|co|app)\b\S*/gi, '[link removed]');
  t = t.replace(/\+?\d[\d\s-]{6,}\d/g, '[number removed]');
  t = t.replace(/(^|\s)@\w{2,}/g, '$1[handle removed]');
  if (blockedRe) t = t.replace(blockedRe, (m) => m[0] + '*'.repeat(m.length - 1));
  return t;
}

// ---------- State ----------
const waitingList = []; // sockets waiting for a match, oldest first
const rooms = new Map();
const reportsByIp = new Map(); // reported IP -> Set of reporter IPs
const bannedIps = new Set();
let roomCounter = 0;

// Uses the server's time zone. Set TZ=Asia/Karachi on the server so "today" means Pakistan time.
function today(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function ipOf(socket) {
  const fwd = socket.handshake.headers['x-forwarded-for'];
  return (fwd ? String(fwd).split(',')[0] : socket.handshake.address || '').trim();
}
function pick(list) { return list[Math.floor(Math.random() * list.length)]; }
function broadcastStats() {
  const online = io.engine.clientsCount;
  const d = D();
  if (online > d.peakOnline) { d.peakOnline = online; d.peakAt = Date.now(); }
  io.emit('stats', { online, duels: d.duelsFinished });
}
setInterval(broadcastStats, 10000);

// ---------- Analytics (kept in memory, last 7 days) ----------
const DUEL_PHASES = ['vs', 'rant', 'judge'];
const serverStartedAt = Date.now();
function freshDay() {
  return {
    day: today(),
    searches: 0, cancelledSearches: 0, waitMsTotal: 0, waitCount: 0,
    duelsStarted: 0, duelsFinished: 0, durationMsTotal: 0,
    abandoned: 0, abandonedIn: { vs: 0, rant: 0, judge: 0 }, skips: 0,
    topics: {},
    miseryTotal: 0, miseryCount: 0, maxMisery: 0,
    verdicts: { decisive: 0, draw: 0 },
    chatRequests: 0, chatsStarted: 0, chatMessages: 0, reactions: 0,
    reports: 0, bans: 0,
    peakOnline: 0, peakAt: null,
    hourly: new Array(24).fill(0),
    visits: 0, clicks: {},
    playersPakistan: 0, playersAbroad: 0,
    countries: {},
    ghostDuels: 0, invitesCreated: 0, invitesJoined: 0, rantsSaved: 0
  };
}
let dayStats = freshDay();
const history = []; // finished days, newest first (last 30)
// Running totals of every finished day, so "all time" = allTimeBase + today.
let allTimeBase = Object.assign(freshDay(), { day: 'all', since: Date.now() });
function D() {
  if (dayStats.day !== today()) {
    addInto(allTimeBase, dayStats);
    history.unshift(summarize(dayStats));
    history.length = Math.min(history.length, 30);
    dayStats = freshDay();
  }
  return dayStats;
}
// Adds one day's raw numbers into a running total (numbers, nested counters, hourly).
function addInto(total, d) {
  Object.keys(d).forEach((k) => {
    const v = d[k];
    if (k === 'day' || k === 'since' || k === 'peakAt') return;
    if (k === 'peakOnline' || k === 'maxMisery') {
      if (v > (total[k] || 0)) { total[k] = v; if (k === 'peakOnline') total.peakAt = d.peakAt; }
    } else if (Array.isArray(v)) {
      total[k] = (total[k] || new Array(v.length).fill(0)).map((x, i) => x + (v[i] || 0));
    } else if (v && typeof v === 'object') {
      total[k] = total[k] || {};
      Object.keys(v).forEach((kk) => { total[k][kk] = (total[k][kk] || 0) + v[kk]; });
    } else if (typeof v === 'number') {
      total[k] = (total[k] || 0) + v;
    }
  });
  return total;
}
function allTime() {
  const t = addInto(JSON.parse(JSON.stringify(allTimeBase)), D());
  return Object.assign(summarize(t), { since: allTimeBase.since });
}
function avg(total, n) { return n ? Math.round((total / n) * 10) / 10 : null; }
function summarize(d) {
  return {
    day: d.day,
    searches: d.searches,
    cancelledSearches: d.cancelledSearches,
    avgWaitSec: avg(d.waitMsTotal / 1000, d.waitCount),
    duelsStarted: d.duelsStarted,
    duelsFinished: d.duelsFinished,
    completionRate: d.duelsStarted ? Math.round((d.duelsFinished / d.duelsStarted) * 100) : null,
    avgDurationSec: avg(d.durationMsTotal / 1000, d.duelsFinished),
    abandoned: d.abandoned,
    abandonedIn: d.abandonedIn,
    skips: d.skips,
    topTopics: Object.entries(d.topics).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([topic, count]) => ({ topic, count })),
    avgMisery: avg(d.miseryTotal, d.miseryCount),
    maxMisery: d.maxMisery,
    verdicts: d.verdicts,
    chatRequests: d.chatRequests,
    chatsStarted: d.chatsStarted,
    chatMessages: d.chatMessages,
    reactions: d.reactions,
    reports: d.reports,
    bans: d.bans,
    peakOnline: d.peakOnline,
    peakAt: d.peakAt,
    hourly: d.hourly,
    visits: d.visits || 0,
    playersPakistan: d.playersPakistan || 0,
    playersAbroad: d.playersAbroad || 0,
    ghostDuels: d.ghostDuels || 0,
    invitesCreated: d.invitesCreated || 0,
    invitesJoined: d.invitesJoined || 0,
    rantsSaved: d.rantsSaved || 0,
    topCountries: Object.entries(d.countries || {}).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([code, count]) => {
      const c = code === 'unknown' ? null : countriesTz.getCountry(code.toUpperCase());
      return { code, name: c ? c.name.replace('United States of America', 'United States') : 'Unknown or hidden', count };
    }),
    totalClicks: Object.values(d.clicks || {}).reduce((a, b) => a + b, 0),
    clicks: Object.entries(d.clicks || {}).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }))
  };
}
function snapshot() {
  let inDuel = 0, inResult = 0, inChat = 0;
  rooms.forEach((r) => {
    if (DUEL_PHASES.includes(r.phase)) inDuel++;
    else if (r.phase === 'result') inResult++;
    else if (r.phase === 'chat') inChat++;
  });
  return {
    now: Date.now(),
    serverStartedAt,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    live: {
      online: io.engine.clientsCount,
      searching: waitingList.length,
      duelsInProgress: inDuel,
      onResultScreen: inResult,
      chatsInProgress: inChat
    },
    today: summarize(D()),
    allTime: allTime(),
    savedTo: DATA_FILE,
    lastSavedAt,
    history,
    rantBank: {
      total: rantBank.length,
      fromPlayers: rantBank.filter((r) => !r.seed).length,
      hidden: rantBank.filter((r) => r.hidden).length,
      latest: rantBank.slice(-40).reverse().map((r) => ({ id: r.id, topic: r.topic, rant: r.rant, seed: r.seed, hidden: r.hidden, uses: r.uses,
        avg: r.ratedCount ? Math.round((r.ratedTotal / r.ratedCount) * 10) : null, at: r.at }))
    },
    customTopics: [...recentCustom.entries()]
      .sort((a, b) => b[1].lastUsed - a[1].lastUsed)
      .slice(0, 50)
      .map(([k, v]) => ({ topic: v.topic, count: v.count, lastUsed: v.lastUsed, hidden: hiddenTopics.has(k) }))
  };
}

// Private stats endpoint. The key is sent in a header so it doesn't end up in URLs or logs.
const failedLogins = new Map(); // ip -> { count, since }
function keyMatches(given) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(STATS_KEY).digest();
  return crypto.timingSafeEqual(a, b);
}
app.get('/stats', (req, res) => res.sendFile(path.join(__dirname, 'public', 'stats.html')));
// Checks the stats key; sends the error itself and returns false when it's wrong.
function requireKey(req, res) {
  res.set('Cache-Control', 'no-store');
  if (!STATS_KEY) { res.status(503).json({ error: 'The stats page is off. Set STATS_KEY on the server to turn it on.' }); return false; }
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const f = failedLogins.get(ip);
  if (f && Date.now() - f.since < 10 * 60 * 1000 && f.count >= 10) {
    res.status(429).json({ error: 'Too many wrong tries. Wait 10 minutes.' });
    return false;
  }
  if (!keyMatches(req.get('x-stats-key') || '')) {
    const cur = f && Date.now() - f.since < 10 * 60 * 1000 ? f : { count: 0, since: Date.now() };
    cur.count++;
    failedLogins.set(ip, cur);
    res.status(401).json({ error: 'Wrong key.' });
    return false;
  }
  failedLogins.delete(ip);
  return true;
}
app.get('/api/stats', (req, res) => {
  if (!requireKey(req, res)) return;
  res.json(snapshot());
});
// Hide or unhide a custom topic from the public topic slider.
app.post('/api/topics/hide', express.json({ limit: '2kb' }), (req, res) => {
  if (!requireKey(req, res)) return;
  const key = topicKey(req.body && req.body.topic);
  if (!key) return res.status(400).json({ error: 'No topic given.' });
  if (req.body.hidden === false) hiddenTopics.delete(key); else hiddenTopics.add(key);
  pushTopics();
  saveData();
  res.json({ ok: true, hidden: hiddenTopics.has(key) });
});

// Hide or unhide a saved rant from past-ranter duels.
app.post('/api/rants/hide', express.json({ limit: '2kb' }), (req, res) => {
  if (!requireKey(req, res)) return;
  const entry = rantBank.find((r) => r.id === (req.body && req.body.id));
  if (!entry) return res.status(404).json({ error: 'No such rant.' });
  entry.hidden = req.body.hidden !== false;
  saveData();
  res.json({ ok: true, hidden: entry.hidden });
});

// ---------- Custom topic slider ----------
const RECENT_TOPIC_MS = 24 * 60 * 60 * 1000;
const recentCustom = new Map(); // topicKey -> { topic, count, lastUsed }
const hiddenTopics = new Set(); // topicKeys you hid from the stats page
const listedTopics = new Set(TOPICS.map((t) => t.toLowerCase()));
function topicKey(t) { return String(t || '').trim().replace(/\s+/g, ' ').toLowerCase(); }
function isCustomTopic(t) { return !!t && !listedTopics.has(topicKey(t)); }

function rememberCustomTopic(topic) {
  if (!isCustomTopic(topic)) return;
  const key = topicKey(topic);
  const cur = recentCustom.get(key) || { topic, count: 0, lastUsed: 0 };
  cur.count++;
  cur.lastUsed = Date.now();
  recentCustom.set(key, cur);
  if (recentCustom.size > 200) {
    const oldest = [...recentCustom.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
    recentCustom.delete(oldest[0]);
  }
}

function topicFeed() {
  const now = Date.now();
  const live = new Map();
  waitingList.forEach((s) => {
    const t = s.data.topic;
    if (!isCustomTopic(t) || hiddenTopics.has(topicKey(t))) return;
    const k = topicKey(t);
    live.set(k, { topic: live.has(k) ? live.get(k).topic : t, waiting: (live.has(k) ? live.get(k).waiting : 0) + 1 });
  });
  const recent = [...recentCustom.entries()]
    .filter(([k, v]) => now - v.lastUsed < RECENT_TOPIC_MS && !hiddenTopics.has(k) && !live.has(k))
    .sort((a, b) => b[1].lastUsed - a[1].lastUsed)
    .slice(0, 15)
    .map(([, v]) => ({ topic: v.topic, count: v.count }));
  return { live: [...live.values()].slice(0, 15), recent };
}

// Send the slider to everyone, at most twice a second.
let topicsTimer = null;
function pushTopics() {
  if (topicsTimer) return;
  topicsTimer = setTimeout(() => { topicsTimer = null; io.emit('topics', topicFeed()); }, 500);
}

// ---------- Duel flow ----------
function createRoom(a, b, topic) {
  const id = 'duel_' + (++roomCounter) + '_' + Date.now().toString(36);
  const room = {
    id,
    players: [a, b],
    names: [a.data.name, b.data.name],
    countries: [a.data.country || null, b.data.country || null],
    topic: topic || a.data.topic || b.data.topic || pick(a.data.desi && b.data.desi ? TOPICS : GLOBAL_TOPICS),
    phase: null,
    timer: null,
    phaseStarted: 0,
    rantMs: 0,
    rants: [null, null],
    rantAt: [null, null],
    ratings: [null, null], // ratings[i] = what player i gave their opponent
    chatWant: [false, false],
    lastMsg: [0, 0],
    startedAt: Date.now(),
    ghost: !!b.isGhost
  };
  rooms.set(id, room);
  rememberCustomTopic(room.topic);
  pushTopics();
  const d = D();
  d.duelsStarted++;
  d.hourly[new Date().getHours()]++;
  [a, b].forEach((s) => {
    if (s.data.searchStart) { d.waitMsTotal += Date.now() - s.data.searchStart; d.waitCount++; s.data.searchStart = null; }
  });
  room.players.forEach((s, i) => {
    s.join(id);
    s.data.roomId = id;
    s.data.idx = i;
    s.emit('matched', { you: i, names: room.names, countries: room.countries, topic: room.topic, ghost: room.ghost });
  });
  if (room.ghost) d.ghostDuels++;
  startPhase(room, 'vs', SECONDS.vs, () => startRant(room));
  return room;
}

function startPhase(room, phase, secs, onEnd, payload) {
  clearTimeout(room.timer);
  room.phase = phase;
  const ms = Math.round(secs * 1000 * SCALE);
  room.phaseStarted = Date.now();
  room.phaseMs = ms;
  room.players.forEach((s, i) => {
    s.emit('phase', Object.assign({ phase, seconds: Math.max(1, Math.round(ms / 1000)) }, payload ? payload(i) : {}));
  });
  room.timer = setTimeout(() => {
    if (rooms.has(room.id) && room.phase === phase) onEnd();
  }, ms);
  return ms;
}

function startRant(room) {
  room.rantMs = startPhase(room, 'rant', SECONDS.rant, () => startJudge(room));
}

function startJudge(room) {
  room.rants = room.rants.map((r) => r || '(ran out of time… the rage was too strong to type)');
  // A past ranter can't rate you, so the Auto-judge does.
  if (room.ghost && !room.ratings[1]) room.ratings[1] = { level: autoJudge(room.rants[0]), auto: true };
  startPhase(room, 'judge', SECONDS.judge, () => finish(room), (i) => ({
    myRant: room.rants[i],
    theirRant: room.rants[1 - i],
    ghostStats: room.ghostStats || null
  }));
}

function baseScore(room, p) {
  return room.ratings[1 - p].level * 10;
}

function bonusesFor(room, p) {
  const list = [];
  const rant = room.rants[p] || '';
  const letters = rant.replace(/[^a-zA-Z]/g, '');
  const caps = letters.replace(/[^A-Z]/g, '').length;
  if (letters.length >= 20 && caps / letters.length >= 0.5) list.push({ label: 'CAPS rage', pts: 10 });
  const t = room.rantAt[p];
  if (t !== null && t < room.rantMs / 2 && rant.length >= 40) list.push({ label: 'Speed ranter', pts: 5 });
  if (/!{3,}/.test(rant)) list.push({ label: '!!!', pts: 5 });
  return list;
}

function finish(room) {
  clearTimeout(room.timer);
  room.phase = 'result';
  room.ratings = room.ratings.map((r) => r || { level: 3 });
  const players = [0, 1].map((p) => {
    const rating = room.ratings[1 - p];
    const suffering = baseScore(room, p);
    const bonuses = bonusesFor(room, p);
    const bonusPts = bonuses.reduce((s, b) => s + b.pts, 0);
    const total = suffering + bonusPts;
    return {
      name: room.names[p],
      country: room.countries[p],
      autoJudged: !!rating.auto,
      level: rating.level,
      suffering, bonuses, bonusPts, total,
      misery: total,
      title: TITLES[rating.level]
    };
  });
  const winner = players[0].total > players[1].total ? 0 : players[1].total > players[0].total ? 1 : null;
  const verdict = winner === null
    ? 'A perfect tie in suffering. The universe is fair for once 🤝'
    : `${room.names[winner]} suffered more. Officially.`;

  room.resultData = { id: room.id, topic: room.topic, players, winner, verdict, ghost: room.ghost };
  afterDuelRants(room);
  room.players.forEach((s) => s.emit('result', room.resultData));

  const d = D();
  d.duelsFinished++;
  d.durationMsTotal += Date.now() - room.startedAt;
  d.topics[room.topic] = (d.topics[room.topic] || 0) + 1;
  players.forEach((p) => { d.miseryTotal += p.misery; d.miseryCount++; d.maxMisery = Math.max(d.maxMisery, p.misery); });
  if (winner === null) d.verdicts.draw++; else d.verdicts.decisive++;
  broadcastStats();
  // Results stay up; close the room if nobody starts a chat within 2 minutes.
  room.timer = setTimeout(() => {
    if (!rooms.has(room.id) || room.phase !== 'result') return;
    room.players.forEach((s) => s.emit('chat_expired'));
    closeRoom(room);
  }, 120000);
}

function startChat(room) {
  D().chatsStarted++;
  startPhase(room, 'chat', SECONDS.chat, () => {
    room.players.forEach((s) => s.emit('room_closed', { reason: 'chat_over' }));
    closeRoom(room);
  });
}

function closeRoom(room) {
  clearTimeout(room.timer);
  room.players.forEach((s) => {
    s.leave(room.id);
    if (s.data.roomId === room.id) s.data.roomId = null;
  });
  rooms.delete(room.id);
}

function leaveRoom(socket, reason = 'left') {
  const room = rooms.get(socket.data.roomId);
  if (!room) return;
  const other = room.players[1 - socket.data.idx];
  if (DUEL_PHASES.includes(room.phase)) {
    const d = D();
    d.abandoned++;
    d.abandonedIn[room.phase]++;
  }
  other.emit('opponent_left', { phase: room.phase, reason });
  closeRoom(room);
}

// Run fn only if the socket is in a room that is in one of the given phases.
function inPhase(socket, phases, fn) {
  const room = rooms.get(socket.data.roomId);
  if (!room || !phases.includes(room.phase)) return;
  fn(room, socket.data.idx);
}

function tooFast(room, i, ms) {
  const now = Date.now();
  if (now - room.lastMsg[i] < ms) return true;
  room.lastMsg[i] = now;
  return false;
}

// ---------- Rant bank: past rants for "Duel a past ranter" ----------
// Only rants from players who ticked "Let my rant be used anonymously" are kept,
// plus the starter rants in seed-rants.js. Names are never kept.
const RANT_BANK_MAX = 3000;
let rantBank = []; // { id, topic, rant, country, desi, pid, at, seed, hidden, ratedCount, ratedTotal, uses }
let rantCounter = 0;

function loadSeeds() {
  SEED_RANTS.forEach((r, i) => {
    const id = 'seed-' + (i + 1);
    if (rantBank.some((x) => x.id === id)) return;
    rantBank.push({
      id, topic: r.topic, rant: clean(r.rant, LIMITS.rant), country: r.country ? { code: r.country, name: (countriesTz.getCountry(r.country.toUpperCase()) || {}).name || '' } : null,
      desi: isDesiTopic(r.topic), pid: null, at: Date.now(), seed: true, hidden: false, ratedCount: 0, ratedTotal: 0, uses: 0
    });
  });
}

// Rough 1-5 score for a rant, used only when nobody is there to judge it.
function autoJudge(rant) {
  const t = String(rant || '');
  if (t.length < 15) return 1;
  let level = 2;
  if (t.length > 120) level++;
  if (t.length > 300) level++;
  const letters = t.replace(/[^a-zA-Z]/g, '');
  const caps = letters.replace(/[^A-Z]/g, '').length;
  if ((letters.length >= 20 && caps / letters.length >= 0.3) || /!{2,}/.test(t) ||
      /\b(worst|hate|never|always|literally|seriously|why|again|every single)\b/i.test(t)) level++;
  return Math.max(1, Math.min(5, level));
}

function pickPastRant(socket) {
  const want = topicKey(socket.data.topic);
  const ok = rantBank.filter((r) => !r.hidden && (!r.pid || r.pid !== socket.data.pid) && topicSuits(r.topic, socket) &&
    !(socket.data.seenRants || []).includes(r.id));
  if (!ok.length) return null;
  const sameTopic = want ? ok.filter((r) => topicKey(r.topic) === want) : [];
  const pool = sameTopic.length ? sameTopic : ok;
  // Prefer rants used less, with some randomness.
  pool.sort((a, b) => a.uses - b.uses);
  const top = pool.slice(0, Math.max(5, Math.ceil(pool.length / 3)));
  return top[Math.floor(Math.random() * top.length)];
}

function makeGhost(entry) {
  return {
    id: 'ghost-' + entry.id, isGhost: true, connected: true, rantId: entry.id,
    data: { name: 'Past ranter', country: entry.country, topic: entry.topic, desi: entry.desi },
    emit() {}, join() {}, leave() {}, disconnect() {}
  };
}

function startGhostDuel(socket) {
  const entry = pickPastRant(socket);
  if (!entry) { socket.emit('no_past_rants'); return false; }
  entry.uses++;
  socket.data.seenRants = (socket.data.seenRants || []).concat(entry.id).slice(-50);
  const ghost = makeGhost(entry);
  const room = createRoom(socket, ghost, entry.topic);
  room.rants[1] = entry.rant;
  room.ghostRantId = entry.id;
  room.ghostStats = entry.ratedCount ? { count: entry.ratedCount, avg: Math.round((entry.ratedTotal / entry.ratedCount) * 10) } : null;
  return true;
}

// After a duel: save consenting players' rants, and record ratings given to past rants.
function afterDuelRants(room) {
  room.players.forEach((s, i) => {
    if (s.isGhost || !s.data.shareRant) return;
    const text = room.rants[i];
    if (!text || text.length < 20 || text.startsWith('(')) return;
    rantBank.push({
      id: 'r' + Date.now().toString(36) + (++rantCounter), topic: room.topic, rant: text, country: room.countries[i],
      desi: !!s.data.desi, pid: s.data.pid || null, at: Date.now(), seed: false, hidden: false, ratedCount: 0, ratedTotal: 0, uses: 0
    });
    D().rantsSaved++;
  });
  if (rantBank.length > RANT_BANK_MAX) rantBank = rantBank.filter((r) => r.seed).concat(rantBank.filter((r) => !r.seed).slice(-(RANT_BANK_MAX - SEED_RANTS.length)));
  if (room.ghost && room.ratings[0]) {
    const entry = rantBank.find((r) => r.id === room.ghostRantId);
    if (entry) { entry.ratedCount++; entry.ratedTotal += room.ratings[0].level; }
  }
}

// ---------- Challenge-a-friend links ----------
const INVITE_MS = 30 * 60 * 1000; // links work for 30 minutes
const invites = new Map(); // code -> { code, pid, socket, data, guest, created }
const invitesByPid = new Map();
function newInviteCode() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let code;
  do { code = Array.from({ length: 6 }, () => chars[crypto.randomInt(chars.length)]).join(''); } while (invites.has(code));
  return code;
}
function dropInvite(inv) {
  if (!inv) return;
  invites.delete(inv.code);
  if (invitesByPid.get(inv.pid) === inv) invitesByPid.delete(inv.pid);
}
function tryStartInvite(inv) {
  const host = inv.socket, guest = inv.guest;
  if (!host || !host.connected || host.data.roomId || !guest || !guest.connected || guest.data.roomId) return false;
  dropInvite(inv);
  D().invitesJoined++;
  createRoom(host, guest, host.data.topic);
  return true;
}
setInterval(() => {
  const now = Date.now();
  invites.forEach((inv) => { if (now - inv.created > INVITE_MS) { if (inv.socket) inv.socket.emit('invite_expired'); dropInvite(inv); } });
}, 60 * 1000);

// ---------- Reconnecting ----------
// Phones cut the connection when you switch apps. Instead of ending the duel, we keep
// the player's seat for a minute and put them back where they were when they return.
const GRACE_MS = Math.round(60 * 1000 * SCALE); // 60 seconds (shorter when testing with TIME_SCALE)
const pending = new Map(); // player id -> { roomId, idx, data, timer, socket }
const recentPids = new Map(); // player id -> last seen, so reconnects don't count as new visits

function stateFor(room, i) {
  return {
    you: i,
    names: room.names,
    countries: room.countries,
    topic: room.topic,
    phase: room.phase,
    seconds: Math.max(1, Math.round((room.phaseStarted + (room.phaseMs || 0) - Date.now()) / 1000)),
    myRant: room.rants[i],
    theirRant: room.phase === 'judge' ? room.rants[1 - i] : null,
    rated: room.ratings[i] !== null,
    result: room.resultData || null,
    chatWanted: room.chatWant[i],
    theyWantChat: room.chatWant[1 - i],
    ghost: room.ghost,
    ghostStats: room.ghostStats || null
  };
}

// ---------- Connections ----------
io.on('connection', (socket) => {
  const ip = ipOf(socket);
  if (bannedIps.has(ip)) { socket.emit('banned'); socket.disconnect(true); return; }
  broadcastStats();
  socket.emit('topics', topicFeed());

  // Each browser tab sends a random id so it can be recognised when it reconnects.
  const auth = socket.handshake.auth || {};
  const pid = typeof auth.pid === 'string' && /^[a-z0-9]{8,40}$/i.test(auth.pid) ? auth.pid : null;
  socket.data.pid = pid;
  if (!pid || !recentPids.has(pid)) D().visits++;
  if (pid) recentPids.set(pid, Date.now());
  if (recentPids.size > 5000) {
    const cutoff = Date.now() - 60 * 60 * 1000;
    recentPids.forEach((t, k) => { if (t < cutoff) recentPids.delete(k); });
  }

  let resumed = false;
  const entry = pid ? pending.get(pid) : null;
  if (entry) {
    pending.delete(pid);
    clearTimeout(entry.timer);
    const room = rooms.get(entry.roomId);
    if (room && room.players[entry.idx] === entry.socket) {
      Object.assign(socket.data, entry.data, { pid, roomId: room.id, idx: entry.idx });
      room.players[entry.idx] = socket;
      socket.join(room.id);
      room.players[1 - entry.idx].emit('opponent_back');
      socket.emit('resume', stateFor(room, entry.idx));
      resumed = true;
    }
  }
  // Host of a friend link coming back (e.g. after switching to WhatsApp to send it).
  const myInvite = pid && !resumed ? invitesByPid.get(pid) : null;
  let inviteBack = false;
  if (myInvite && myInvite.socket && myInvite.socket !== socket && !myInvite.socket.connected) {
    Object.assign(socket.data, { name: myInvite.socket.data.name, topic: myInvite.socket.data.topic, desi: myInvite.socket.data.desi,
      shareRant: myInvite.socket.data.shareRant, country: myInvite.socket.data.country });
    myInvite.socket = socket;
    socket.emit('invite_created', { code: myInvite.code, minutes: Math.max(1, Math.round((INVITE_MS - (Date.now() - myInvite.created)) / 60000)), resumed: true });
    inviteBack = true;
    if (tryStartInvite(myInvite)) resumed = true;
  }
  socket.emit('session', { resumed, invite: inviteBack });
  // Tell the page which flag we'd show, so the player can see it before choosing.
  socket.emit('your_country', countryFromTimeZone(auth.tz));

  // Click tracking: the page sends the name of each button or link that was clicked.
  socket.data.trackWindow = { start: Date.now(), n: 0 };
  socket.on('track', (name) => {
    if (typeof name !== 'string' || !/^[a-z0-9_-]{1,40}$/i.test(name)) return;
    const w = socket.data.trackWindow;
    if (Date.now() - w.start > 1000) { w.start = Date.now(); w.n = 0; }
    if (++w.n > 10) return; // at most 10 a second per visitor
    const clicks = D().clicks;
    if (!(name in clicks) && Object.keys(clicks).length >= 150) return;
    clicks[name] = (clicks[name] || 0) + 1;
  });

  function leaveQueue() {
    const i = waitingList.indexOf(socket);
    if (i === -1) return false;
    waitingList.splice(i, 1);
    pushTopics();
    return true;
  }

  // Matching: same topic first. A "strict" player (one who tapped a live topic in the
  // slider) only takes their own topic; everyone else matches anyone so nobody waits long.
  function joinQueue() {
    for (let i = waitingList.length - 1; i >= 0; i--) {
      const w = waitingList[i];
      if (!w.connected || w.data.roomId) waitingList.splice(i, 1);
    }
    if (!waitingList.includes(socket)) { D().searches++; socket.data.searchStart = Date.now(); }
    leaveQueue();
    const mine = topicKey(socket.data.topic);
    let partner = mine ? waitingList.find((w) => topicKey(w.data.topic) === mine) : null;
    // Otherwise anyone, as long as neither player's topic is a desi one the other wouldn't get.
    if (!partner) partner = waitingList.find((w) => !(w.data.strict && socket.data.strict) &&
      topicSuits(w.data.topic, socket) && topicSuits(socket.data.topic, w));
    if (partner) {
      waitingList.splice(waitingList.indexOf(partner), 1);
      let topic = null;
      if (mine && topicKey(partner.data.topic) === mine) topic = partner.data.topic;
      else if (socket.data.strict) topic = socket.data.topic;
      else if (partner.data.strict) topic = partner.data.topic;
      createRoom(partner, socket, topic);
      pushTopics();
    } else {
      waitingList.push(socket);
      socket.emit('searching');
      pushTopics();
    }
  }

  // Name, topic, region, flag and sharing choice, sent with every way of starting a duel.
  function setPlayer(data) {
    socket.data.name = clean(data.name, LIMITS.name) || 'Anonymous';
    socket.data.topic = clean(data.topic, LIMITS.topic) || null;
    socket.data.desi = !!data.desi;
    socket.data.shareRant = !!data.shareRant;
    socket.data.country = data.showFlag === false ? null : countryFromTimeZone(data.tz);
  }

  // Nobody around: duel a past ranter instead.
  socket.on('ghost_duel', (data) => {
    if (socket.data.roomId || bannedIps.has(ip)) return;
    if (data && typeof data === 'object') setPlayer(data);
    leaveQueue();
    if (!startGhostDuel(socket)) joinQueue();
  });

  // Challenge a friend: make a private link.
  socket.on('create_invite', (data) => {
    if (socket.data.roomId || bannedIps.has(ip) || !socket.data.pid || !data || typeof data !== 'object') return;
    setPlayer(data);
    leaveQueue();
    dropInvite(invitesByPid.get(socket.data.pid));
    const inv = { code: newInviteCode(), pid: socket.data.pid, socket, guest: null, created: Date.now() };
    invites.set(inv.code, inv);
    invitesByPid.set(inv.pid, inv);
    D().invitesCreated++;
    socket.emit('invite_created', { code: inv.code, minutes: INVITE_MS / 60000 });
  });
  socket.on('cancel_invite', () => dropInvite(invitesByPid.get(socket.data.pid)));
  socket.on('check_invite', (code) => {
    const inv = typeof code === 'string' ? invites.get(code.toLowerCase()) : null;
    socket.emit('invite_info', inv ? { ok: true, name: inv.socket ? inv.socket.data.name : '', topic: inv.socket ? inv.socket.data.topic : null } : { ok: false });
  });
  socket.on('join_invite', (data) => {
    if (socket.data.roomId || bannedIps.has(ip) || !data || typeof data !== 'object') return;
    const inv = typeof data.code === 'string' ? invites.get(data.code.toLowerCase()) : null;
    if (!inv || inv.pid === socket.data.pid) { socket.emit('invite_invalid'); return; }
    setPlayer(data);
    leaveQueue();
    inv.guest = socket;
    if (!tryStartInvite(inv)) socket.emit('invite_waiting', { name: inv.socket ? inv.socket.data.name : 'your friend' });
  });

  socket.on('find_duel', (data) => {
    if (socket.data.roomId || bannedIps.has(ip)) return;
    data = data || {};
    socket.data.name = clean(data.name, LIMITS.name) || 'Anonymous';
    // Any topic is allowed: one from the list or one the player typed.
    socket.data.topic = clean(data.topic, LIMITS.topic) || null;
    // The page tells us if the player's device is set to Pakistan time.
    socket.data.desi = !!data.desi;
    socket.data.shareRant = !!data.shareRant;
    // Country flag: worked out from the time zone, and only if the player didn't turn it off.
    socket.data.country = data.showFlag === false ? null : countryFromTimeZone(data.tz);
    const d = D();
    d[socket.data.desi ? 'playersPakistan' : 'playersAbroad']++;
    const cc = socket.data.country ? socket.data.country.code : 'unknown';
    d.countries[cc] = (d.countries[cc] || 0) + 1;
    // Tapped a live topic: only match on it, if someone is still waiting on it.
    socket.data.strict = !!data.strict && !!socket.data.topic &&
      waitingList.some((w) => w !== socket && topicKey(w.data.topic) === topicKey(socket.data.topic));
    joinQueue();
  });

  // Skip: leave this opponent and look for a new one straight away.
  socket.on('skip', () => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !DUEL_PHASES.includes(room.phase) || bannedIps.has(ip)) return;
    D().skips++;
    const wasGhost = room.ghost;
    leaveRoom(socket, 'skip');
    if (!(wasGhost && startGhostDuel(socket))) joinQueue();
  });

  socket.on('cancel_search', () => {
    if (leaveQueue()) { D().cancelledSearches++; socket.data.searchStart = null; }
  });

  socket.on('submit_rant', (text) => inPhase(socket, ['rant'], (room, i) => {
    if (room.rants[i] !== null) return;
    room.rants[i] = clean(text, LIMITS.rant) || '(was too angry to type anything)';
    room.rantAt[i] = Date.now() - room.phaseStarted;
    room.players[1 - i].emit('opponent_done', { what: 'rant' });
    if (room.rants.every((r) => r !== null)) startJudge(room);
  }));

  socket.on('react', (emoji) => inPhase(socket, ['judge'], (room, i) => {
    if (!REACTIONS.includes(emoji) || tooFast(room, i, 700)) return;
    room.players[1 - i].emit('reaction', emoji);
    D().reactions++;
  }));

  socket.on('submit_judgement', (data) => inPhase(socket, ['judge'], (room, i) => {
    if (room.ratings[i] !== null || !data || typeof data !== 'object') return;
    const level = Number(data.level);
    room.ratings[i] = { level: LEVELS.includes(level) ? level : 3 };
    room.players[1 - i].emit('opponent_done', { what: 'judgement' });
    if (room.ratings.every((r) => r !== null)) finish(room);
  }));

  socket.on('want_chat', () => inPhase(socket, ['result'], (room, i) => {
    if (room.ghost) return;
    if (!room.chatWant[i]) D().chatRequests++;
    room.chatWant[i] = true;
    if (room.chatWant.every(Boolean)) startChat(room);
    else room.players[1 - i].emit('chat_request');
  }));

  socket.on('chat_msg', (text) => inPhase(socket, ['chat'], (room, i) => {
    if (tooFast(room, i, 600)) return;
    const t = clean(text, LIMITS.chat);
    if (t) { io.to(room.id).emit('chat_msg', { from: i, text: t }); D().chatMessages++; }
  }));

  socket.on('report', (reason) => {
    const room = rooms.get(socket.data.roomId);
    if (!room) return;
    const i = socket.data.idx;
    const other = room.players[1 - i];
    if (room.ghost) {
      // Reporting a past rant hides it from everyone; there's nobody to ban.
      const entry = rantBank.find((r) => r.id === room.ghostRantId);
      if (entry) entry.hidden = true;
      console.warn('[REPORT past rant]', JSON.stringify({ at: new Date().toISOString(), reason: clean(reason, LIMITS.reason), id: room.ghostRantId, rant: room.rants[1] }));
      D().reports++;
      socket.emit('room_closed', { reason: 'reported' });
      closeRoom(room);
      saveData();
      return;
    }
    const otherIp = ipOf(other);
    console.warn('[REPORT]', JSON.stringify({
      at: new Date().toISOString(),
      reason: clean(reason, LIMITS.reason),
      reporter: room.names[i],
      reported: room.names[1 - i],
      reportedIp: otherIp,
      topic: room.topic,
      rant: room.rants[1 - i]
    }));
    const reporters = reportsByIp.get(otherIp) || new Set();
    reporters.add(ip);
    reportsByIp.set(otherIp, reporters);
    D().reports++;
    socket.emit('room_closed', { reason: 'reported' });
    other.emit('room_closed', { reason: 'ended' });
    closeRoom(room);
    if (reporters.size >= REPORTS_TO_BAN) {
      if (!bannedIps.has(otherIp)) D().bans++;
      bannedIps.add(otherIp);
      other.emit('banned');
      other.disconnect(true);
    }
  });

  socket.on('leave', () => leaveRoom(socket));

  socket.on('disconnect', () => {
    leaveQueue();
    invites.forEach((inv) => { if (inv.guest === socket) inv.guest = null; });
    const room = rooms.get(socket.data.roomId);
    const idx = socket.data.idx;
    if (room && socket.data.pid && room.players[idx] === socket) {
      // Keep their seat for a minute in case they come back.
      room.players[1 - idx].emit('opponent_away', { seconds: GRACE_MS / 1000 });
      const held = { roomId: room.id, idx, data: Object.assign({}, socket.data), socket, timer: null };
      held.timer = setTimeout(() => {
        if (pending.get(socket.data.pid) === held) pending.delete(socket.data.pid);
        const r = rooms.get(held.roomId);
        if (r && r.players[idx] === socket) leaveRoom(socket);
      }, GRACE_MS);
      pending.set(socket.data.pid, held);
    } else {
      leaveRoom(socket);
    }
    broadcastStats();
  });
});

// ---------- Saving stats so they survive deploys and restarts ----------
// On Azure, /home is permanent storage that deploys don't touch. Locally it's ./data.
const DATA_DIR = process.env.DATA_DIR || (process.env.WEBSITE_SITE_NAME ? '/home/data/rant-duel' : path.join(__dirname, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'stats.json');
let lastSavedAt = null;

function saveData() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const data = {
      v: 1,
      savedAt: Date.now(),
      dayStats, history, allTimeBase,
      recentCustom: [...recentCustom.entries()],
      hiddenTopics: [...hiddenTopics],
      bannedIps: [...bannedIps],
      reportsByIp: [...reportsByIp.entries()].map(([ip, set]) => [ip, [...set]]),
      rantBank
    };
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, DATA_FILE);
    lastSavedAt = data.savedAt;
  } catch (e) {
    console.error('Could not save stats:', e.message);
  }
}

function loadData() {
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (data.v !== 1) return;
    if (data.dayStats) dayStats = Object.assign(freshDay(), data.dayStats);
    if (Array.isArray(data.history)) history.push(...data.history.slice(0, 30));
    if (data.allTimeBase) allTimeBase = Object.assign(allTimeBase, data.allTimeBase);
    (data.recentCustom || []).forEach(([k, v]) => recentCustom.set(k, v));
    (data.hiddenTopics || []).forEach((k) => hiddenTopics.add(k));
    (data.bannedIps || []).forEach((ip) => bannedIps.add(ip));
    (data.reportsByIp || []).forEach(([ip, list]) => reportsByIp.set(ip, new Set(list)));
    if (Array.isArray(data.rantBank)) rantBank = data.rantBank;
    lastSavedAt = data.savedAt || null;
    D(); // rolls the day over if the server was off at midnight
    console.log('Loaded saved stats from', DATA_FILE);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('Could not load saved stats:', e.message);
  }
}

loadData();
loadSeeds(); // adds any starter rants not already saved
setInterval(saveData, 30 * 1000);
// Azure stops the app with SIGTERM before a deploy or restart: save first.
['SIGTERM', 'SIGINT'].forEach((sig) => process.on(sig, () => { saveData(); process.exit(0); }));

server.listen(PORT, () => console.log(`Rant Duel running on http://localhost:${PORT}`));
