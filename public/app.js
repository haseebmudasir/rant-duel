(() => {
  'use strict';

  // If you host the frontend separately from the server, set
  // window.RANT_DUEL_SERVER = 'https://api.yourdomain.rocks' before this script.
  const socket = io(window.RANT_DUEL_SERVER || undefined, { autoConnect: false });

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);

  const TOPICS = [
    'University life', 'Office life', 'Load-shedding', 'Relatives at weddings',
    'Group projects', 'Traffic', 'My phone battery', 'Monday mornings',
    'Situationships', 'Slow WiFi', 'Exams', 'Group chats', 'Customer service',
    'Food delivery', 'Neighbours', 'Siblings'
  ];
  const LEVELS = [
    { level: 1, face: '😐', label: 'Mild' },
    { level: 2, face: '😕', label: 'Annoying' },
    { level: 3, face: '😣', label: 'Painful' },
    { level: 4, face: '😭', label: 'Tragic' },
    { level: 5, face: '💀', label: 'Destroyed' }
  ];
  const BADGES = {
    hilarious: '😂 Hilarious',
    dramatic: '🎭 Dramatic',
    petty: '🤏 Petty',
    valid: '✅ Valid',
    clown: '🤡 Clown behaviour'
  };
  const levelInfo = (n) => LEVELS.find((l) => l.level === n) || LEVELS[2];
  const REACTIONS = ['😭', '💀', '😂', '😤', '🤡', '🫡', '😱', '🙄'];
  const DUEL_SCREENS = ['rant', 'rate', 'rebuttal', 'verdict'];

  // localStorage can be unavailable (private mode etc.), so wrap it.
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* ignore */ } }
  };

  let me = 0;
  let names = ['', ''];
  let current = null;
  let timerId = null;
  let lastResult = null;

  // ---------- Helpers ----------
  function show(id) {
    current = id;
    $$('.screen').forEach((s) => { s.hidden = s.id !== 'screen-' + id; });
    $('#hud').hidden = !DUEL_SCREENS.includes(id);
    window.scrollTo(0, 0);
  }

  function startTimer(seconds, el = $('#timer')) {
    clearInterval(timerId);
    const end = Date.now() + seconds * 1000;
    const tick = () => {
      const left = Math.max(0, Math.round((end - Date.now()) / 1000));
      el.textContent = Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
      el.classList.toggle('urgent', left <= 10);
      if (left === 0) clearInterval(timerId);
    };
    tick();
    timerId = setInterval(tick, 250);
  }

  function ended(emoji, title, text) {
    clearInterval(timerId);
    $('#ended-emoji').textContent = emoji;
    $('#ended-title').textContent = title;
    $('#ended-text').textContent = text;
    show('ended');
  }

  function setText(sel, text) { $$(sel).forEach((el) => { el.textContent = text; }); }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function floatEmoji(emoji) {
    const f = el('span', 'float', emoji);
    f.style.left = (10 + Math.random() * 80) + '%';
    $('#reactions-layer').appendChild(f);
    setTimeout(() => f.remove(), 2500);
  }

  function setScores(you, them) {
    const max = 100;
    $('#bar-you').style.width = Math.min(100, (you / max) * 100) + '%';
    $('#bar-them').style.width = Math.min(100, (them / max) * 100) + '%';
    $('#score-you').textContent = you;
    $('#score-them').textContent = them;
  }

  // ---------- Record ----------
  function renderRecord() {
    const r = store.get('rd_record', { wins: 0, losses: 0, draws: 0, best: 0, streak: 0 });
    const box = $('#record');
    box.replaceChildren();
    [['wins', 'Wins'], ['losses', 'Losses'], ['draws', 'Draws'], ['best', 'Best misery']].forEach(([k, label]) => {
      const d = el('div');
      d.append(el('b', null, String(r[k])), el('span', null, label));
      box.appendChild(d);
    });
    if (r.streak >= 2) {
      const s = el('p', 'muted small center-text', `🔥 ${r.streak}-duel misery streak`);
      s.style.gridColumn = '1 / -1';
      s.style.margin = '4px 0 0';
      box.appendChild(s);
    }
  }

  function saveResult(res) {
    const r = store.get('rd_record', { wins: 0, losses: 0, draws: 0, best: 0, streak: 0 });
    if (res.winner === null) { r.draws++; }
    else if (res.winner === me) { r.wins++; r.streak++; }
    else { r.losses++; r.streak = 0; }
    r.best = Math.max(r.best, res.players[me].misery);
    store.set('rd_record', r);
    return r;
  }

  // ---------- Gate & home ----------
  function goHome() {
    clearInterval(timerId);
    renderRecord();
    show('home');
  }

  $('#agree-btn').addEventListener('click', () => {
    store.set('rd_agreed', true);
    socket.connect();
    goHome();
  });

  const topicSelect = $('#topic-select');
  topicSelect.appendChild(new Option('🎲 Random topic', ''));
  TOPICS.forEach((t) => topicSelect.appendChild(new Option(t, t)));
  $('#name-input').value = store.get('rd_name', '');

  $('#find-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('#name-input').value.trim();
    if (!name) return;
    store.set('rd_name', name);
    if (!socket.connected) socket.connect();
    socket.emit('find_duel', { name, topic: topicSelect.value });
    show('search');
  });

  $('#cancel-search').addEventListener('click', () => { socket.emit('cancel_search'); goHome(); });
  $('#ended-home').addEventListener('click', goHome);
  $('#again-btn').addEventListener('click', () => { socket.emit('leave'); goHome(); });

  // ---------- Round 1: rant ----------
  const rantInput = $('#rant-input');
  rantInput.addEventListener('input', () => {
    const v = rantInput.value;
    $('#rant-count').textContent = v.length + '/600';
    const letters = v.replace(/[^a-zA-Z]/g, '');
    const caps = letters.replace(/[^A-Z]/g, '').length;
    const pct = letters.length ? Math.round((caps / letters.length) * 100) : 0;
    $('#caps-meter').textContent = letters.length >= 20 && pct >= 50 ? '🔥 CAPS RAGE BONUS' : (pct ? `CAPS ${pct}%` : '');
  });
  $('#rant-submit').addEventListener('click', () => {
    if (!rantInput.value.trim()) { rantInput.focus(); return; }
    socket.emit('submit_rant', rantInput.value);
    rantInput.disabled = true;
    $('#rant-submit').disabled = true;
    $('#rant-status').textContent = 'Rant locked in. Waiting for your opponent to finish…';
  });

  // ---------- Round 2: rate ----------
  let pickedLevel = null;
  let pickedBadge = null;

  function updateJudgeButton() {
    const btn = $('#rate-submit');
    btn.disabled = !(pickedLevel && pickedBadge);
    btn.textContent = btn.disabled ? 'Pick a level and a badge' : 'Lock it in 🔒';
  }

  function choiceButton(cls, content, onPick, group) {
    const b = el('button', cls);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', 'false');
    if (typeof content === 'string') b.textContent = content; else b.append(...content);
    b.addEventListener('click', () => {
      group.querySelectorAll('[role=radio]').forEach((x) => x.setAttribute('aria-checked', 'false'));
      b.setAttribute('aria-checked', 'true');
      onPick();
      updateJudgeButton();
    });
    return b;
  }

  function buildJudge() {
    pickedLevel = null;
    pickedBadge = null;
    const levels = $('#levels');
    const badges = $('#badges');
    levels.replaceChildren();
    badges.replaceChildren();
    LEVELS.forEach((l) => {
      levels.appendChild(choiceButton('level',
        [el('span', 'face', l.face), el('span', 'lbl', l.label), el('span', 'pts', '+' + l.level * 10)],
        () => { pickedLevel = l.level; }, levels));
    });
    Object.entries(BADGES).forEach(([key, label]) => {
      badges.appendChild(choiceButton('badge-btn', label, () => { pickedBadge = key; }, badges));
    });
    updateJudgeButton();
  }

  function buildReactions(container) {
    container.replaceChildren();
    REACTIONS.forEach((r) => {
      const b = el('button', null, r);
      b.type = 'button';
      b.setAttribute('aria-label', 'React ' + r);
      b.addEventListener('click', () => { socket.emit('react', r); floatEmoji(r); });
      container.appendChild(b);
    });
  }
  buildReactions($('#reaction-bar'));
  buildReactions($('#reaction-bar-2'));

  $('#rate-submit').addEventListener('click', () => {
    if (!pickedLevel || !pickedBadge) return;
    socket.emit('submit_rating', { level: pickedLevel, badge: pickedBadge });
    $$('#levels button, #badges button').forEach((b) => { b.disabled = true; });
    $('#rate-submit').disabled = true;
    $('#rate-submit').textContent = 'Locked 🔒';
    $('#rate-status').textContent = 'Judgement locked. Waiting for them to judge you…';
  });

  // ---------- Round 3: rebuttal ----------
  const rebInput = $('#reb-input');
  rebInput.addEventListener('input', () => { $('#reb-count').textContent = rebInput.value.length + '/200'; });
  $('#reb-submit').addEventListener('click', () => {
    if (!rebInput.value.trim()) { rebInput.focus(); return; }
    socket.emit('submit_rebuttal', rebInput.value);
    rebInput.disabled = true;
    $('#reb-submit').disabled = true;
    $('#reb-status').textContent = 'Comeback fired. Waiting for theirs…';
  });

  // ---------- Verdict ----------
  $$('[data-vote]').forEach((b) => b.addEventListener('click', () => {
    socket.emit('vote', b.dataset.vote);
    $$('[data-vote]').forEach((x) => { x.disabled = true; });
    b.classList.add('picked');
    $('#vote-status').textContent = 'Vote cast. Waiting for their verdict…';
  }));

  // ---------- Result ----------
  function renderScorecard(res) {
    const you = res.players[me];
    const them = res.players[1 - me];
    const card = $('#scorecard');
    card.replaceChildren();
    card.append(el('div', 'sc-head', '🥊 RANT DUEL · OFFICIAL RESULT'), el('div', 'sc-topic', 'Topic: ' + res.topic));

    const table = el('table', 'sc-table');
    const addRow = (cls, label, a, b) => {
      const tr = el('tr', cls);
      tr.append(el('td', 'cat', label), el('td', 'you', a), el('td', 'them', b));
      table.appendChild(tr);
      return tr;
    };
    const head = el('tr');
    head.append(el('th'), el('th', 'you', you.name), el('th', 'them', them.name));
    table.appendChild(head);
    addRow('', '😭 Suffering', `${levelInfo(you.level).face} ${you.suffering}`, `${levelInfo(them.level).face} ${them.suffering}`);
    addRow('', '🗳️ Verdict vote', you.verdictPts ? '+' + you.verdictPts : '0', them.verdictPts ? '+' + them.verdictPts : '0');
    const bonusText = (p) => p.bonuses.length ? p.bonuses.map((b) => `+${b.pts} ${b.label}`).join('\n') : '0';
    const bonus = addRow('', '⚡ Bonuses', bonusText(you), bonusText(them));
    bonus.querySelectorAll('td.you, td.them').forEach((t) => { t.style.whiteSpace = 'pre-line'; });
    addRow('total', 'TOTAL', String(you.total), String(them.total));
    card.appendChild(table);

    const badges = el('p', 'sc-badge');
    const name = (p) => el('b', null, p.name);
    badges.append(name(you), ' got ', el('b', null, BADGES[you.badge] || '–'), ' · ', name(them), ' got ', el('b', null, BADGES[them.badge] || '–'));
    card.appendChild(badges);

    const win = el('div', 'sc-winner');
    if (res.winner === null) {
      win.append(el('div', 'big', '🤝 IT\'S A DRAW'));
    } else {
      const w = res.players[res.winner];
      const big = el('div', 'big', '🏆 WINNER: ' + w.name);
      big.style.color = res.winner === me ? 'var(--you)' : 'var(--them)';
      win.append(big, el('div', 'title', '"' + w.title + '"'));
    }
    card.appendChild(win);
    card.appendChild(el('p', 'sc-verdict', res.verdict));
    card.appendChild(el('div', 'sc-foot', location.host || 'RANT DUEL'));
  }

  function shareText(res) {
    const you = res.players[me];
    if (res.winner === null) return `My Rant Duel about "${res.topic}" ended in a draw 🤝 Misery index: ${you.misery}/100. Who suffered more? Fight me 🥊`;
    if (res.winner === me) return `I just won a Rant Duel 🏆 "${you.title}". Misery index: ${you.misery}/100 on "${res.topic}". Think you've suffered more? 🥊`;
    return `I lost a Rant Duel 😭 Someone suffered more than me about "${res.topic}" (my misery index: ${you.misery}/100). Your turn 🥊`;
  }

  $('#share-btn').addEventListener('click', () => {
    if (!lastResult) return;
    const url = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(shareText(lastResult)) + '&url=' + encodeURIComponent(location.origin);
    window.open(url, '_blank', 'noopener');
  });

  $('#download-btn').addEventListener('click', async () => {
    if (typeof html2canvas !== 'function') { $('#result-status').textContent = 'Image download is unavailable right now. Try a screenshot!'; return; }
    const canvas = await html2canvas($('#scorecard'), { backgroundColor: '#14111c', scale: 2 });
    const a = document.createElement('a');
    a.download = 'rant-duel-result.png';
    a.href = canvas.toDataURL('image/png');
    a.click();
  });

  $('#chat-btn').addEventListener('click', () => {
    socket.emit('want_chat');
    $('#chat-btn').disabled = true;
    $('#result-status').textContent = 'Asked to chat. If they tap "Let\'s talk" too, the chat opens.';
  });

  // ---------- Chat ----------
  function addMsg(cls, text) {
    const log = $('#chat-log');
    log.appendChild(el('div', 'msg ' + cls, text));
    log.scrollTop = log.scrollHeight;
  }
  $('#chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = $('#chat-input').value.trim();
    if (!v) return;
    socket.emit('chat_msg', v);
    $('#chat-input').value = '';
  });
  $('#chat-leave').addEventListener('click', () => { socket.emit('leave'); goHome(); });

  // ---------- Forfeit & report ----------
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-action]');
    if (!b) return;
    if (b.dataset.action === 'report') $('#report-modal').hidden = false;
    if (b.dataset.action === 'forfeit') {
      socket.emit('leave');
      ended('🏳️', 'You forfeited', 'No shame. Some days the suffering is too much to even rant about.');
    }
  });
  $('#report-cancel').addEventListener('click', () => { $('#report-modal').hidden = true; });
  $('#report-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const reason = new FormData(e.target).get('reason');
    socket.emit('report', reason);
    $('#report-modal').hidden = true;
  });

  // ---------- Socket events ----------
  socket.on('stats', (s) => {
    $('#stat-online').textContent = s.online;
    $('#stat-duels').textContent = s.duels;
  });

  socket.on('matched', (data) => {
    me = data.you;
    names = data.names;
    lastResult = null;
    setText('.topic-text', data.topic);
    $('#vs-you').textContent = names[me];
    $('#vs-them').textContent = names[1 - me];
    $('#hud-you').textContent = names[me];
    $('#hud-them').textContent = names[1 - me];
    $('#chat-them').textContent = names[1 - me];
    setScores(0, 0);
    $('#score-you').textContent = '–';
    $('#score-them').textContent = '–';
    show('vs');
  });

  socket.on('phase', (p) => {
    switch (p.phase) {
      case 'rant':
        rantInput.value = '';
        rantInput.disabled = false;
        rantInput.dispatchEvent(new Event('input'));
        $('#rant-submit').disabled = false;
        $('#rant-status').textContent = '';
        show('rant');
        rantInput.focus();
        startTimer(p.seconds);
        break;
      case 'rate':
        $('#rate-my-rant').textContent = p.myRant;
        $('#rate-their-rant').textContent = p.theirRant;
        buildJudge();
        $('#rate-status').textContent = '';
        show('rate');
        startTimer(p.seconds);
        break;
      case 'rebuttal':
        setScores(p.liveScores[me], p.liveScores[1 - me]);
        {
          const r = p.ratingForMe || { level: 3, badge: null };
          const info = levelInfo(r.level);
          const box = $('#rating-reveal');
          box.replaceChildren(
            el('span', 'face', info.face),
            document.createTextNode(`${names[1 - me]} rated your suffering `),
            el('b', null, `${info.label} (+${r.level * 10})`),
            document.createTextNode(r.badge ? ' and called your rant ' : ''),
            r.badge ? el('b', null, BADGES[r.badge]) : document.createTextNode('')
          );
        }
        $('#reb-their-rant').textContent = p.theirRant;
        rebInput.value = '';
        rebInput.disabled = false;
        $('#reb-count').textContent = '0/200';
        $('#reb-submit').disabled = false;
        $('#reb-status').textContent = '';
        show('rebuttal');
        startTimer(p.seconds);
        break;
      case 'verdict':
        $('#ver-my-reb').textContent = p.myRebuttal;
        $('#ver-their-reb').textContent = p.theirRebuttal;
        $$('[data-vote]').forEach((x) => { x.disabled = false; x.classList.remove('picked'); });
        $('#vote-status').textContent = '';
        show('verdict');
        startTimer(p.seconds);
        break;
      case 'chat':
        $('#chat-log').replaceChildren();
        $('#chat-input').disabled = false;
        addMsg('sys', `You and ${names[1 - me]} have 5 minutes. Be nice. Don't share personal info.`);
        show('chat');
        startTimer(p.seconds, $('#chat-timer'));
        $('#chat-input').focus();
        break;
    }
  });

  socket.on('opponent_done', ({ what }) => {
    const msgs = {
      rant: ['#rant-status', `👀 ${names[1 - me]} finished their rant.`],
      rating: ['#rate-status', `⚖️ ${names[1 - me]} has scored you.`],
      rebuttal: ['#reb-status', `🔥 ${names[1 - me]} fired their comeback.`],
      vote: ['#vote-status', `🗳️ ${names[1 - me]} has voted.`]
    };
    const m = msgs[what];
    if (!m) return;
    const status = $(m[0]);
    if (!status.textContent || status.textContent.startsWith('👀') || status.textContent.startsWith('⚖️') ||
        status.textContent.startsWith('🔥') || status.textContent.startsWith('🗳️')) status.textContent = m[1];
  });

  socket.on('reaction', floatEmoji);

  socket.on('result', (res) => {
    clearInterval(timerId);
    lastResult = res;
    saveResult(res);
    renderScorecard(res);
    $('#chat-btn').disabled = false;
    $('#result-status').textContent = '';
    show('result');
    if (res.winner === me) ['🏆', '🎉', '🥊'].forEach((e, i) => setTimeout(() => floatEmoji(e), i * 250));
  });

  socket.on('chat_request', () => {
    $('#result-status').textContent = `💬 ${names[1 - me]} wants to talk! Tap "Let's talk" to open the chat.`;
  });

  socket.on('chat_expired', () => {
    $('#chat-btn').disabled = true;
    if (current === 'result') $('#result-status').textContent = 'The chat window for this duel has closed.';
  });

  socket.on('chat_msg', (m) => addMsg(m.from === me ? 'you' : 'them', m.text));

  socket.on('opponent_left', () => {
    if (current === 'result') {
      $('#chat-btn').disabled = true;
      $('#result-status').textContent = `${names[1 - me]} has left the arena.`;
    } else if (current === 'chat') {
      addMsg('sys', `${names[1 - me]} left the chat.`);
      $('#chat-input').disabled = true;
      clearInterval(timerId);
    } else if (DUEL_SCREENS.includes(current) || current === 'vs') {
      ended('🏃', 'Your opponent ran away', `${names[1 - me]} left mid-duel. Clearly they couldn't handle your suffering.`);
    }
  });

  socket.on('room_closed', ({ reason }) => {
    if (reason === 'reported') ended('🚩', 'Thanks for reporting', 'That duel is over. People reported by several others get blocked.');
    else if (reason === 'chat_over') {
      addMsg('sys', 'Time\'s up! Chat closed.');
      $('#chat-input').disabled = true;
      setTimeout(() => { if (current === 'chat') ended('⏰', 'Chat time is up', 'Hope you made a fellow sufferer feel a little better.'); }, 2500);
    } else ended('🛑', 'Duel ended', 'This duel was ended.');
  });

  socket.on('banned', () => ended('⛔', 'You\'ve been blocked', 'Several people reported you, so you can\'t join duels anymore.'));

  socket.on('disconnect', () => {
    if (DUEL_SCREENS.includes(current) || ['vs', 'search', 'chat'].includes(current)) {
      ended('📡', 'Connection lost', 'Check your internet and start a new duel.');
    }
  });

  // ---------- Start ----------
  if (store.get('rd_agreed', false)) { socket.connect(); goHome(); }
  else show('gate');
})();
