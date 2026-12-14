'use strict';
/*
 * Rant Duel — server
 * Matches two strangers, runs the duel rounds, scores them, and relays chat.
 * Everything is kept in memory: restart the server and it all resets.
 */
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const BLOCKED_WORDS = require('./blocked-words');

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
app.get('/health', (req, res) => res.send('ok'));

// ---------- Settings ----------
const SECONDS = { vs: 4, rant: 180, rate: 45, rebuttal: 60, verdict: 30, chat: 300 };
const LIMITS = { name: 16, rant: 600, rebuttal: 200, chat: 300, reason: 60 };
// Round 2: each player taps a suffering level (1-5) and gives the other's rant a badge.
const LEVELS = [1, 2, 3, 4, 5]; // worth 10, 20, 30, 40, 50 points
const BADGES = ['hilarious', 'dramatic', 'petty', 'valid', 'clown'];
const REACTIONS = ['😭', '💀', '😂', '😤', '🤡', '🫡', '😱', '🙄'];
const REPORTS_TO_BAN = 3;
const TOPICS = [
  'University life', 'Office life', 'Load-shedding', 'Relatives at weddings',
  'Group projects', 'Traffic', 'My phone battery', 'Monday mornings',
  'Situationships', 'Slow WiFi', 'Exams', 'Group chats', 'Customer service',
  'Food delivery', 'Neighbours', 'Siblings'
];
// Winner's title comes from the badge their opponent gave them.
const TITLES = {
  hilarious: 'Comedic Sufferer',
  dramatic: 'Drama Royalty',
  petty: 'Petty Champion',
  valid: 'Rightfully Furious',
  clown: 'Certified Clown 🤡'
};
// Scoring (out of 100):
//   suffering rating from opponent: 10-50
//   opponent votes that you suffered more: +30
//   bonuses: CAPS rage +10, speed +5, "!!!" +5
const VERDICT_POINTS = 30;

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
let waiting = null;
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
const DUEL_PHASES = ['vs', 'rant', 'rate', 'rebuttal', 'verdict'];
const serverStartedAt = Date.now();
function freshDay() {
  return {
    day: today(),
    searches: 0, cancelledSearches: 0, waitMsTotal: 0, waitCount: 0,
    duelsStarted: 0, duelsFinished: 0, durationMsTotal: 0,
    abandoned: 0, abandonedIn: { vs: 0, rant: 0, rate: 0, rebuttal: 0, verdict: 0 },
    topics: {},
    miseryTotal: 0, miseryCount: 0, maxMisery: 0,
    verdicts: { decisive: 0, draw: 0, petty: 0, wholesome: 0, unanimous: 0, noVotes: 0 },
    chatRequests: 0, chatsStarted: 0, chatMessages: 0, reactions: 0,
    reports: 0, bans: 0,
    peakOnline: 0, peakAt: null,
    hourly: new Array(24).fill(0)
  };
}
let dayStats = freshDay();
const history = []; // finished days, newest first
function D() {
  if (dayStats.day !== today()) {
    history.unshift(summarize(dayStats));
    history.length = Math.min(history.length, 7);
    dayStats = freshDay();
  }
  return dayStats;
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
    hourly: d.hourly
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
      searching: waiting && waiting.connected ? 1 : 0,
      duelsInProgress: inDuel,
      onResultScreen: inResult,
      chatsInProgress: inChat
    },
    today: summarize(D()),
    history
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
app.get('/api/stats', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!STATS_KEY) return res.status(503).json({ error: 'The stats page is off. Set STATS_KEY on the server to turn it on.' });
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  const f = failedLogins.get(ip);
  if (f && Date.now() - f.since < 10 * 60 * 1000 && f.count >= 10) {
    return res.status(429).json({ error: 'Too many wrong tries. Wait 10 minutes.' });
  }
  if (!keyMatches(req.get('x-stats-key') || '')) {
    const cur = f && Date.now() - f.since < 10 * 60 * 1000 ? f : { count: 0, since: Date.now() };
    cur.count++;
    failedLogins.set(ip, cur);
    return res.status(401).json({ error: 'Wrong key.' });
  }
  failedLogins.delete(ip);
  res.json(snapshot());
});

// ---------- Duel flow ----------
function createRoom(a, b) {
  const id = 'duel_' + (++roomCounter) + '_' + Date.now().toString(36);
  const room = {
    id,
    players: [a, b],
    names: [a.data.name, b.data.name],
    topic: a.data.topic || b.data.topic || pick(TOPICS),
    phase: null,
    timer: null,
    phaseStarted: 0,
    rantMs: 0,
    rants: [null, null],
    rantAt: [null, null],
    ratings: [null, null], // ratings[i] = what player i gave their opponent
    rebuttals: [null, null],
    votes: [null, null], // votes[i] = index of who player i says suffered more
    chatWant: [false, false],
    lastMsg: [0, 0],
    startedAt: Date.now()
  };
  rooms.set(id, room);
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
    s.emit('matched', { you: i, names: room.names, topic: room.topic });
  });
  startPhase(room, 'vs', SECONDS.vs, () => startRant(room));
}

function startPhase(room, phase, secs, onEnd, payload) {
  clearTimeout(room.timer);
  room.phase = phase;
  const ms = Math.round(secs * 1000 * SCALE);
  room.phaseStarted = Date.now();
  room.players.forEach((s, i) => {
    s.emit('phase', Object.assign({ phase, seconds: Math.max(1, Math.round(ms / 1000)) }, payload ? payload(i) : {}));
  });
  room.timer = setTimeout(() => {
    if (rooms.has(room.id) && room.phase === phase) onEnd();
  }, ms);
  return ms;
}

function startRant(room) {
  room.rantMs = startPhase(room, 'rant', SECONDS.rant, () => startRate(room));
}

function startRate(room) {
  room.rants = room.rants.map((r) => r || '(ran out of time… the rage was too strong to type)');
  startPhase(room, 'rate', SECONDS.rate, () => startRebuttal(room), (i) => ({
    myRant: room.rants[i],
    theirRant: room.rants[1 - i]
  }));
}

function baseScore(room, p) {
  return room.ratings[1 - p].level * 10;
}

function startRebuttal(room) {
  room.ratings = room.ratings.map((r) => r || { level: 3, badge: null });
  startPhase(room, 'rebuttal', SECONDS.rebuttal, () => startVerdict(room), (i) => ({
    liveScores: [baseScore(room, 0), baseScore(room, 1)],
    theirRant: room.rants[1 - i],
    ratingForMe: room.ratings[1 - i]
  }));
}

function startVerdict(room) {
  room.rebuttals = room.rebuttals.map((r) => r || '(…left speechless)');
  startPhase(room, 'verdict', SECONDS.verdict, () => finish(room), (i) => ({
    myRant: room.rants[i],
    theirRant: room.rants[1 - i],
    myRebuttal: room.rebuttals[i],
    theirRebuttal: room.rebuttals[1 - i]
  }));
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
  const players = [0, 1].map((p) => {
    const rating = room.ratings[1 - p];
    const suffering = baseScore(room, p);
    const verdictPts = room.votes[1 - p] === p ? VERDICT_POINTS : 0;
    const bonuses = bonusesFor(room, p);
    const bonusPts = bonuses.reduce((s, b) => s + b.pts, 0);
    const total = Math.min(100, suffering + verdictPts + bonusPts);
    return {
      name: room.names[p],
      level: rating.level,
      badge: rating.badge,
      suffering, verdictPts, bonuses, bonusPts, total,
      misery: total,
      title: TITLES[rating.badge] || (rating.level >= 4 ? 'Certified Most Suffering' : 'Brave Sufferer')
    };
  });

  const [v0, v1] = room.votes;
  let winner = players[0].total > players[1].total ? 0 : players[1].total > players[0].total ? 1 : null;
  let verdict;
  if (v0 === null && v1 === null) verdict = 'Nobody voted. Too tired to even judge 😴';
  else if (v0 === 0 && v1 === 1) { verdict = 'PETTY DRAW 🤡 Both refused to admit the other had it worse.'; winner = null; }
  else if (v0 === 1 && v1 === 0) verdict = 'WHOLESOME 🤝 Both think the other one suffered more.';
  else if (v0 === v1) verdict = `UNANIMOUS: both agree ${room.names[v0]} suffered more.`;
  else { const v = v0 !== null ? v0 : v1; verdict = `${room.names[v]} got a vote for suffering more.`; }

  room.players.forEach((s) => s.emit('result', { topic: room.topic, players, winner, verdict }));

  const d = D();
  d.duelsFinished++;
  d.durationMsTotal += Date.now() - room.startedAt;
  d.topics[room.topic] = (d.topics[room.topic] || 0) + 1;
  players.forEach((p) => { d.miseryTotal += p.misery; d.miseryCount++; d.maxMisery = Math.max(d.maxMisery, p.misery); });
  if (v0 === null && v1 === null) d.verdicts.noVotes++;
  else if (v0 === 0 && v1 === 1) d.verdicts.petty++;
  else if (v0 === 1 && v1 === 0) d.verdicts.wholesome++;
  else if (v0 === v1) d.verdicts.unanimous++;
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

function leaveRoom(socket) {
  const room = rooms.get(socket.data.roomId);
  if (!room) return;
  const other = room.players[1 - socket.data.idx];
  if (DUEL_PHASES.includes(room.phase)) {
    const d = D();
    d.abandoned++;
    d.abandonedIn[room.phase]++;
  }
  other.emit('opponent_left', { phase: room.phase });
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

// ---------- Connections ----------
io.on('connection', (socket) => {
  const ip = ipOf(socket);
  if (bannedIps.has(ip)) { socket.emit('banned'); socket.disconnect(true); return; }
  broadcastStats();

  socket.on('find_duel', (data) => {
    if (socket.data.roomId || bannedIps.has(ip)) return;
    data = data || {};
    socket.data.name = clean(data.name, LIMITS.name) || 'Anonymous';
    socket.data.topic = TOPICS.includes(data.topic) ? data.topic : null;
    if (waiting !== socket) { D().searches++; socket.data.searchStart = Date.now(); }
    if (waiting && waiting !== socket && waiting.connected && !waiting.data.roomId) {
      const other = waiting;
      waiting = null;
      createRoom(other, socket);
    } else {
      waiting = socket;
      socket.emit('searching');
    }
  });

  socket.on('cancel_search', () => {
    if (waiting === socket) { waiting = null; D().cancelledSearches++; socket.data.searchStart = null; }
  });

  socket.on('submit_rant', (text) => inPhase(socket, ['rant'], (room, i) => {
    if (room.rants[i] !== null) return;
    room.rants[i] = clean(text, LIMITS.rant) || '(was too angry to type anything)';
    room.rantAt[i] = Date.now() - room.phaseStarted;
    room.players[1 - i].emit('opponent_done', { what: 'rant' });
    if (room.rants.every((r) => r !== null)) startRate(room);
  }));

  socket.on('react', (emoji) => inPhase(socket, ['rate', 'rebuttal', 'verdict'], (room, i) => {
    if (!REACTIONS.includes(emoji) || tooFast(room, i, 700)) return;
    room.players[1 - i].emit('reaction', emoji);
    D().reactions++;
  }));

  socket.on('submit_rating', (data) => inPhase(socket, ['rate'], (room, i) => {
    if (room.ratings[i] !== null || !data || typeof data !== 'object') return;
    const level = Number(data.level);
    room.ratings[i] = {
      level: LEVELS.includes(level) ? level : 3,
      badge: BADGES.includes(data.badge) ? data.badge : null
    };
    room.players[1 - i].emit('opponent_done', { what: 'rating' });
    if (room.ratings.every((r) => r !== null)) startRebuttal(room);
  }));

  socket.on('submit_rebuttal', (text) => inPhase(socket, ['rebuttal'], (room, i) => {
    if (room.rebuttals[i] !== null) return;
    room.rebuttals[i] = clean(text, LIMITS.rebuttal) || '(…left speechless)';
    room.players[1 - i].emit('opponent_done', { what: 'rebuttal' });
    if (room.rebuttals.every((r) => r !== null)) startVerdict(room);
  }));

  socket.on('vote', (choice) => inPhase(socket, ['verdict'], (room, i) => {
    if (room.votes[i] !== null || (choice !== 'me' && choice !== 'them')) return;
    room.votes[i] = choice === 'me' ? i : 1 - i;
    room.players[1 - i].emit('opponent_done', { what: 'vote' });
    if (room.votes.every((v) => v !== null)) finish(room);
  }));

  socket.on('want_chat', () => inPhase(socket, ['result'], (room, i) => {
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
    const otherIp = ipOf(other);
    console.warn('[REPORT]', JSON.stringify({
      at: new Date().toISOString(),
      reason: clean(reason, LIMITS.reason),
      reporter: room.names[i],
      reported: room.names[1 - i],
      reportedIp: otherIp,
      topic: room.topic,
      rant: room.rants[1 - i],
      rebuttal: room.rebuttals[1 - i]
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
    if (waiting === socket) waiting = null;
    leaveRoom(socket);
    broadcastStats();
  });
});

server.listen(PORT, () => console.log(`Rant Duel running on http://localhost:${PORT}`));
