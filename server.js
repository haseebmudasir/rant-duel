'use strict';
/*
 * Rant Duel — server
 * Matches two strangers, runs the duel rounds, scores them, and relays chat.
 * Everything is kept in memory: restart the server and it all resets.
 */
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const BLOCKED_WORDS = require('./blocked-words');

const PORT = process.env.PORT || 3000;
// TIME_SCALE=0.1 makes every round 10x shorter (handy while testing).
const SCALE = Number(process.env.TIME_SCALE) || 1;
// If the frontend is hosted on a different domain, set CLIENT_ORIGIN to it.
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || '*';

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: CLIENT_ORIGIN } });

app.use(express.static(path.join(__dirname, 'public')));
app.use('/vendor', express.static(path.join(__dirname, 'node_modules/html2canvas/dist')));
app.get('/health', (req, res) => res.send('ok'));

// ---------- Settings ----------
const SECONDS = { vs: 4, rant: 120, rate: 60, rebuttal: 60, verdict: 30, chat: 300 };
const LIMITS = { name: 16, rant: 600, rebuttal: 200, chat: 300, reason: 60 };
const CATEGORIES = ['suffering', 'drama', 'pettiness', 'funny', 'validity'];
const REACTIONS = ['😭', '💀', '😂', '😤', '🤡', '🫡', '😱', '🙄'];
const REPORTS_TO_BAN = 3;
const TOPICS = [
  'University life', 'Office life', 'Load-shedding', 'Relatives at weddings',
  'Group projects', 'Traffic', 'My phone battery', 'Monday mornings',
  'Situationships', 'Slow WiFi', 'Exams', 'Group chats', 'Customer service',
  'Food delivery', 'Neighbours', 'Siblings'
];
const TITLES = {
  suffering: 'Certified Most Suffering',
  drama: 'Drama Royalty',
  pettiness: 'Petty Champion',
  funny: 'Comedic Sufferer',
  validity: 'Rightfully Furious'
};
// Highest possible total: 5 categories x 10, plus every bonus.
const MAX_TOTAL = 50 + 3 + 3 + 2 + 1 + 5;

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
let stats = { day: today(), duels: 0 };
let roomCounter = 0;

function today() { return new Date().toISOString().slice(0, 10); }
function ipOf(socket) {
  const fwd = socket.handshake.headers['x-forwarded-for'];
  return (fwd ? String(fwd).split(',')[0] : socket.handshake.address || '').trim();
}
function pick(list) { return list[Math.floor(Math.random() * list.length)]; }
function broadcastStats() {
  if (stats.day !== today()) stats = { day: today(), duels: 0 };
  io.emit('stats', { online: io.engine.clientsCount, duels: stats.duels });
}
setInterval(broadcastStats, 10000);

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
    lastMsg: [0, 0]
  };
  rooms.set(id, room);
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
  const r = room.ratings[1 - p];
  return CATEGORIES.reduce((sum, c) => sum + r[c], 0);
}

function startRebuttal(room) {
  room.ratings = room.ratings.map((r) => r || Object.fromEntries(CATEGORIES.map((c) => [c, 5])));
  startPhase(room, 'rebuttal', SECONDS.rebuttal, () => startVerdict(room), (i) => ({
    liveScores: [baseScore(room, 0), baseScore(room, 1)],
    theirRant: room.rants[1 - i]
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
  if (letters.length >= 20 && caps / letters.length >= 0.5) list.push({ label: 'CAPS LOCK RAGE', pts: 3 });
  const lit = (rant.match(/\bliterally\b/gi) || []).length;
  if (lit >= 2) list.push({ label: `Said "literally" ${lit}×`, pts: Math.min(lit, 3) });
  const t = room.rantAt[p];
  if (t !== null && t < room.rantMs / 2 && rant.length >= 40) list.push({ label: 'Speed ranter', pts: 2 });
  if (/!{3,}/.test(rant)) list.push({ label: 'Excessive !!!', pts: 1 });
  if (room.votes[1 - p] === p) list.push({ label: 'Opponent admitted defeat', pts: 5 });
  return list;
}

function finish(room) {
  clearTimeout(room.timer);
  room.phase = 'result';
  const players = [0, 1].map((p) => {
    const ratings = room.ratings[1 - p];
    const base = baseScore(room, p);
    const bonuses = bonusesFor(room, p);
    const total = base + bonuses.reduce((s, b) => s + b.pts, 0);
    const best = CATEGORIES.reduce((a, c) => (ratings[c] > ratings[a] ? c : a), CATEGORIES[0]);
    return {
      name: room.names[p], ratings, base, bonuses, total,
      misery: Math.min(100, Math.round((total / MAX_TOTAL) * 100)),
      title: TITLES[best]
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
  stats.day === today() ? stats.duels++ : (stats = { day: today(), duels: 1 });
  broadcastStats();
  // Results stay up; close the room if nobody starts a chat within 2 minutes.
  room.timer = setTimeout(() => {
    if (!rooms.has(room.id) || room.phase !== 'result') return;
    room.players.forEach((s) => s.emit('chat_expired'));
    closeRoom(room);
  }, 120000);
}

function startChat(room) {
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
    if (waiting && waiting !== socket && waiting.connected && !waiting.data.roomId) {
      const other = waiting;
      waiting = null;
      createRoom(other, socket);
    } else {
      waiting = socket;
      socket.emit('searching');
    }
  });

  socket.on('cancel_search', () => { if (waiting === socket) waiting = null; });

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
  }));

  socket.on('submit_rating', (scores) => inPhase(socket, ['rate'], (room, i) => {
    if (room.ratings[i] !== null || !scores || typeof scores !== 'object') return;
    room.ratings[i] = Object.fromEntries(CATEGORIES.map((c) => {
      const n = Math.round(Number(scores[c]));
      return [c, Number.isFinite(n) ? Math.min(10, Math.max(0, n)) : 5];
    }));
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
    room.chatWant[i] = true;
    if (room.chatWant.every(Boolean)) startChat(room);
    else room.players[1 - i].emit('chat_request');
  }));

  socket.on('chat_msg', (text) => inPhase(socket, ['chat'], (room, i) => {
    if (tooFast(room, i, 600)) return;
    const t = clean(text, LIMITS.chat);
    if (t) io.to(room.id).emit('chat_msg', { from: i, text: t });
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
    socket.emit('room_closed', { reason: 'reported' });
    other.emit('room_closed', { reason: 'ended' });
    closeRoom(room);
    if (reporters.size >= REPORTS_TO_BAN) {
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
