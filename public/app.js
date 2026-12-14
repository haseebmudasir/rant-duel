(() => {
  'use strict';

  // If you host the frontend separately from the server, set
  // window.RANT_DUEL_SERVER = 'https://api.yourdomain.rocks' before this script.
  // A random id for this tab, so the server can put you back in your duel after a
  // dropped connection (switching apps on a phone does that). Kept for this tab only.
  function tabId() {
    try {
      let id = sessionStorage.getItem('rd_pid');
      if (!id) { id = Math.random().toString(36).slice(2) + Date.now().toString(36); sessionStorage.setItem('rd_pid', id); }
      return id;
    } catch (e) {
      return Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
  }
  let deviceZone = '';
  try { deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* ignore */ }
  const socket = io(window.RANT_DUEL_SERVER || undefined, { autoConnect: false, auth: { pid: tabId(), tz: deviceZone } });

  const $ = (s) => document.querySelector(s);
  const $$ = (s) => document.querySelectorAll(s);

  // Keep in step with TOPICS in server.js (the server picks from that list for "Random").
  const TOPIC_GROUPS = {
    'Desi life': ['Load-shedding', 'Relatives at weddings', 'Rishta aunties', 'Careem & Bykea rides',
      'PTCL internet', 'Desi parents', 'Gas shortage in winter', 'Water tanker drama',
      'Petrol prices', 'Shaadi season', 'Traffic in Karachi & Lahore'],
    'Study & work': ['University life', 'Group projects', 'Exams', 'Online classes', 'Office life',
      'Job hunting', 'Interviews', 'Meetings that could be emails', 'My boss', 'Internships'],
    'Everyday life': ['Monday mornings', 'Slow WiFi', 'My phone battery', 'Food delivery', 'Customer service',
      'Group chats', 'Neighbours', 'Siblings', 'Roommates', 'Situationships', 'Dating apps',
      'Being left on read', 'Public transport', 'Airports & flights', 'Gym people',
      'Spoilers', 'Bad haircuts', 'Software updates', 'Weather', 'Rent', 'Landlords',
      'Self-checkout machines', 'Autocorrect', 'People who walk slowly', 'Loud chewers']
  };
  const CUSTOM = '__custom';
  // Players whose device is on Pakistan time get desi topics; everyone else gets global ones.
  const IN_PAKISTAN = deviceZone === 'Asia/Karachi';
  const GROUP_ORDER = IN_PAKISTAN ? ['Desi life', 'Study & work', 'Everyday life'] : ['Everyday life', 'Study & work', 'Desi life'];
  const LEVELS = [
    { level: 1, face: '😐', label: 'Mild' },
    { level: 2, face: '😕', label: 'Annoying' },
    { level: 3, face: '😣', label: 'Painful' },
    { level: 4, face: '😭', label: 'Tragic' },
    { level: 5, face: '💀', label: 'Destroyed' }
  ];
  const levelInfo = (n) => LEVELS.find((l) => l.level === n) || LEVELS[2];
  const REACTIONS = ['😭', '💀', '😂', '😤', '🤡', '🫡', '😱', '🙄'];
  const DUEL_SCREENS = ['rant', 'rate'];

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

  // ---------- Click tracking ----------
  // Every click on a button, link or "How it works" is counted on the stats page.
  // Only the button's name is sent, never anything typed.
  function track(name) {
    if (name && /^[a-z0-9_-]{1,40}$/i.test(name)) socket.emit('track', name);
  }
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-track], button, a, summary');
    if (!t) return;
    track(t.dataset.track || (t.id ? t.id.replace(/-/g, '_') : ''));
  }, true);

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

  // ---------- Record ----------
  function renderRecord() {
    const r = store.get('rd_record', { wins: 0, losses: 0, draws: 0, best: 0, streak: 0 });
    const box = $('#record');
    box.replaceChildren();
    [['wins', 'Wins'], ['losses', 'Losses'], ['draws', 'Draws'], ['best', 'Best score']].forEach(([k, label]) => {
      const d = el('div');
      d.append(el('b', null, String(r[k])), el('span', null, label));
      box.appendChild(d);
    });
    if (r.streak >= 2) {
      const s = el('p', 'muted small center-text', `🔥 ${r.streak}-duel win streak`);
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
  topicSelect.appendChild(new Option('✏️ Write my own topic…', CUSTOM));
  GROUP_ORDER.map((g) => [g, TOPIC_GROUPS[g]]).forEach(([group, list]) => {
    const g = document.createElement('optgroup');
    g.label = group;
    list.forEach((t) => g.appendChild(new Option(t, t)));
    topicSelect.appendChild(g);
  });
  const customInput = $('#custom-topic');
  topicSelect.addEventListener('change', () => {
    track(topicSelect.value === CUSTOM ? 'topic_write_own' : topicSelect.value ? 'topic_from_list' : 'topic_random');
    const isCustom = topicSelect.value === CUSTOM;
    $('#custom-topic-wrap').hidden = !isCustom;
    customInput.required = isCustom;
    if (isCustom) customInput.focus();
  });
  $('#name-input').value = store.get('rd_name', '');
  $('#share-rant').checked = store.get('rd_share', false);

  let lastSearch = null;
  // Everything the server needs to know about you, sent with every way of starting a duel.
  function withPlayer(search) {
    return Object.assign({ desi: IN_PAKISTAN, tz: deviceZone, showFlag: showFlagBox.checked, shareRant: $('#share-rant').checked }, search);
  }

  // After 15 seconds of searching, offer a past ranter or a friend link.
  let searchOfferTimer = null;
  function showSearch(title) {
    $('#search-title').textContent = title;
    $('#search-sub').textContent = 'Keep this tab open. Share the site with a friend to get matched faster.';
    $('#search-options').hidden = true;
    clearTimeout(searchOfferTimer);
    searchOfferTimer = setTimeout(() => { if (current === 'search') $('#search-options').hidden = false; }, 15000);
    show('search');
  }

  function findDuel(search) {
    lastSearch = search;
    if (!socket.connected) socket.connect();
    socket.emit('find_duel', withPlayer(search));
    showSearch(search.topic ? `Finding someone to rant about "${search.topic}"…` : 'Looking for someone who\'s also suffering…');
  }

  // Reads the name and topic from the form. Returns null (and focuses the box) if something's missing.
  function readForm() {
    const name = $('#name-input').value.trim();
    if (!name) { $('#name-input').focus(); return null; }
    let topic = topicSelect.value;
    if (topic === CUSTOM) {
      topic = customInput.value.trim();
      if (!topic) { customInput.focus(); return null; }
    }
    store.set('rd_name', name);
    store.set('rd_share', $('#share-rant').checked);
    return { name, topic };
  }

  $('#find-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = readForm();
    if (!f) return;
    if (pendingInvite) { joinInvite(f.name); return; }
    findDuel(f);
  });

  $('#cancel-search').addEventListener('click', () => { clearTimeout(searchOfferTimer); socket.emit('cancel_search'); goHome(); });

  // ---------- Duel a past ranter ----------
  function ghostDuel(search) {
    lastSearch = search;
    if (!socket.connected) socket.connect();
    socket.emit('ghost_duel', withPlayer(search));
    showSearch('Finding a past ranter for you…');
  }
  $('#ghost-btn').addEventListener('click', () => { const f = readForm(); if (f) ghostDuel(f); });
  $('#search-ghost').addEventListener('click', () => ghostDuel(lastSearch || { name: $('#name-input').value.trim() || 'Anonymous', topic: '' }));
  socket.on('no_past_rants', () => {
    $('#search-sub').textContent = 'No past rants available for that topic yet, so we put you back in the queue.';
    $('#search-options').hidden = true;
  });

  // ---------- Challenge a friend ----------
  let inviteLink = '';
  function createInvite(search) {
    lastSearch = search;
    if (!socket.connected) socket.connect();
    socket.emit('create_invite', withPlayer(search));
  }
  $('#invite-btn').addEventListener('click', () => { const f = readForm(); if (f) createInvite(f); });
  $('#search-invite').addEventListener('click', () => {
    clearTimeout(searchOfferTimer);
    socket.emit('cancel_search');
    createInvite(lastSearch || { name: $('#name-input').value.trim() || 'Anonymous', topic: '' });
  });
  socket.on('invite_created', ({ code, minutes }) => {
    inviteLink = location.origin + '/?duel=' + code;
    $('#invite-link').value = inviteLink;
    const msg = `I challenge you to a Rant Duel 🥊 Who suffered more? ${inviteLink}`;
    $('#invite-wa').href = 'https://wa.me/?text=' + encodeURIComponent(msg);
    $('#invite-share').hidden = !navigator.share;
    $('#invite-sub').textContent = `The duel starts as soon as they open it and tap Accept. The link works for ${minutes} minutes.`;
    $('#invite-status').textContent = 'Waiting for your friend… You can switch apps to send it; we\'ll keep your spot.';
    if (current !== 'invite') show('invite');
  });
  $('#invite-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(inviteLink); $('#invite-status').textContent = '✅ Link copied! Paste it to your friend.'; }
    catch (e) { $('#invite-link').select(); $('#invite-status').textContent = 'Select the link above and copy it.'; }
  });
  $('#invite-share').addEventListener('click', () => {
    navigator.share({ title: 'Rant Duel', text: 'I challenge you to a Rant Duel 🥊 Who suffered more?', url: inviteLink }).catch(() => {});
  });
  $('#invite-cancel').addEventListener('click', () => { socket.emit('cancel_invite'); goHome(); });
  socket.on('invite_expired', () => {
    if (current === 'invite') ended('⌛', 'Your challenge link expired', 'Nobody opened it in time. Make a new one and send it again!');
  });

  // Opening someone's link: ?duel=code
  let pendingInvite = null;
  const inviteMatch = location.search.match(/[?&]duel=([a-z0-9]{6})\b/i);
  if (inviteMatch) pendingInvite = inviteMatch[1].toLowerCase();
  function clearInvite(message) {
    pendingInvite = null;
    try { history.replaceState(null, '', location.pathname); } catch (e) { /* ignore */ }
    $('#find-btn').textContent = '🥊 Find a duel';
    $('#topic-select').disabled = false;
    $('#invite-btn').hidden = false;
    $('#ghost-btn').hidden = false;
    const b = $('#invite-banner');
    b.textContent = message || '';
    b.hidden = !message;
  }
  function joinInvite(name) {
    lastSearch = { name, topic: '' };
    socket.emit('join_invite', withPlayer({ code: pendingInvite, name }));
    showSearch('Joining your friend\'s duel…');
    $('#search-options').hidden = true;
    clearTimeout(searchOfferTimer);
  }
  socket.on('invite_info', (info) => {
    if (!pendingInvite) return;
    if (!info.ok) { clearInvite('⌛ That challenge link has expired or was already used. You can still find a random duel!'); return; }
    const b = $('#invite-banner');
    b.replaceChildren('🥊 ', el('b', null, info.name || 'Your friend'), ' challenged you to a Rant Duel' + (info.topic ? ` about "${info.topic}"` : '') + '! Enter your name and tap Accept.');
    b.hidden = false;
    $('#find-btn').textContent = '🥊 Accept challenge';
    $('#topic-select').disabled = true;
    $('#invite-btn').hidden = true;
    $('#ghost-btn').hidden = true;
  });
  socket.on('invite_invalid', () => {
    clearInvite('⌛ That challenge link has expired or was already used. You can still find a random duel!');
    goHome();
  });
  socket.on('invite_waiting', ({ name }) => {
    $('#search-title').textContent = `Waiting for ${name} to come back…`;
    $('#search-sub').textContent = 'They probably switched apps to send you the link. The duel starts when they return.';
  });
  socket.on('connect', () => { if (pendingInvite) socket.emit('check_invite', pendingInvite); });

  // ---------- Rant Hour: every day 10–11 PM Pakistan time (17:00–18:00 UTC) ----------
  const RANT_HOUR_UTC = 17;
  function updateRantHour() {
    const box = $('#rant-hour');
    const now = new Date();
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), RANT_HOUR_UTC));
    const end = new Date(start.getTime() + 60 * 60 * 1000);
    if (now >= start && now < end) {
      const left = Math.ceil((end - now) / 60000);
      box.className = 'rant-hour live';
      box.replaceChildren('🔥 ', el('b', null, 'Rant Hour is live!'), ` Most people are online now. ${left} min left.`);
    } else {
      const next = now < start ? start : new Date(start.getTime() + 24 * 60 * 60 * 1000);
      const mins = Math.round((next - now) / 60000);
      const h = Math.floor(mins / 60), m = mins % 60;
      const at = next.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      box.className = 'rant-hour';
      box.replaceChildren('⏰ ', el('b', null, 'Rant Hour'), ` starts in ${h ? h + 'h ' : ''}${m}m (${at} your time). That's when most people duel.`);
    }
    box.hidden = false;
  }
  updateRantHour();
  setInterval(() => { if (current === 'home') updateRantHour(); }, 30000);

  $('#ended-home').addEventListener('click', goHome);
  $('#ended-again').addEventListener('click', () => { if (lastSearch) findDuel(lastSearch); else goHome(); });

  // ---------- Custom topic slider ----------
  function renderTopics(feed) {
    const box = $('#topic-chips');
    box.replaceChildren();
    const items = feed.live.map((x) => ({ topic: x.topic, live: true, meta: x.waiting === 1 ? '1 waiting now' : `${x.waiting} waiting now` }))
      .concat(feed.recent.map((x) => ({ topic: x.topic, live: false, meta: x.count === 1 ? 'used once today' : `used ${x.count}× today` })));
    $('#topic-slider').hidden = items.length === 0;
    items.forEach((it) => {
      const b = el('button', 'chip' + (it.live ? ' live' : ''));
      b.type = 'button';
      b.dataset.track = it.live ? 'slider_live_topic' : 'slider_recent_topic';
      b.title = it.topic;
      b.append(el('span', 't', it.topic), el('span', 'm', it.meta));
      b.addEventListener('click', () => {
        const name = $('#name-input').value.trim();
        if (!name) {
          $('#slider-hint').textContent = 'Type your fighter name first 👇';
          $('#name-input').focus();
          return;
        }
        $('#slider-hint').textContent = '';
        store.set('rd_name', name);
        findDuel({ name, topic: it.topic, strict: it.live });
      });
      box.appendChild(b);
    });
  }
  socket.on('topics', renderTopics);

  // Skip: drop this opponent and look for a new one right away.
  $('#skip-btn').addEventListener('click', () => {
    socket.emit('skip');
    clearInterval(timerId);
    $('#search-title').textContent = 'Skipped! Finding you a new opponent…';
    show('search');
  });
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

  function buildJudge() {
    pickedLevel = null;
    const levels = $('#levels');
    levels.replaceChildren();
    LEVELS.forEach((l) => {
      const b = el('button', 'level');
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      b.append(el('span', 'face', l.face), el('span', 'lbl', l.label), el('span', 'pts', String(l.level * 10)));
      b.dataset.track = 'rating_' + l.level * 10;
      b.addEventListener('click', () => {
        levels.querySelectorAll('[role=radio]').forEach((x) => x.setAttribute('aria-checked', 'false'));
        b.setAttribute('aria-checked', 'true');
        pickedLevel = l.level;
        $('#rate-submit').disabled = false;
      });
      levels.appendChild(b);
    });
    $('#rate-submit').disabled = true;
    $('#rate-submit').textContent = 'Submit';
  }

  function buildReactions(container) {
    container.replaceChildren();
    REACTIONS.forEach((r) => {
      const b = el('button', null, r);
      b.type = 'button';
      b.dataset.track = 'reaction_' + (REACTIONS.indexOf(r) + 1);
      b.setAttribute('aria-label', 'React ' + r);
      b.addEventListener('click', () => { socket.emit('react', r); floatEmoji(r); });
      container.appendChild(b);
    });
  }
  buildReactions($('#reaction-bar'));

  $('#rate-submit').addEventListener('click', () => {
    if (!pickedLevel) return;
    socket.emit('submit_judgement', { level: pickedLevel });
    $$('#levels button').forEach((b) => { b.disabled = true; });
    $('#rate-submit').disabled = true;
    $('#rate-submit').textContent = 'Submitted ✓';
    $('#rate-status').textContent = 'Rating sent. Waiting for them to rate you…';
  });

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
    const thYou = el('th', 'you');
    const thThem = el('th', 'them');
    nameWithFlag(thYou, you.name, you.country);
    nameWithFlag(thThem, them.name, them.country);
    head.append(el('th'), thYou, thThem);
    table.appendChild(head);
    addRow('', '😭 Suffering', `${levelInfo(you.level).face} ${you.suffering}${you.autoJudged ? ' 🤖' : ''}`, `${levelInfo(them.level).face} ${them.suffering}`);
    const bonusText = (p) => p.bonuses.length ? p.bonuses.map((b) => `+${b.pts} ${b.label}`).join('\n') : '0';
    const bonus = addRow('', '⚡ Bonuses', bonusText(you), bonusText(them));
    bonus.querySelectorAll('td.you, td.them').forEach((t) => { t.style.whiteSpace = 'pre-line'; });
    addRow('total', 'TOTAL', String(you.total), String(them.total));
    card.appendChild(table);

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
    if (res.ghost) card.appendChild(el('p', 'sc-topic', '👻 vs a past ranter · 🤖 your rating came from the Auto-judge'));
    card.appendChild(el('div', 'sc-foot', location.host || 'RANT DUEL'));
  }

  function shareText(res) {
    const you = res.players[me];
    if (res.winner === null) return `My Rant Duel about "${res.topic}" ended in a perfect tie 🤝 (${you.total} points each). Who suffered more? Fight me 🥊`;
    if (res.winner === me) return `I just won a Rant Duel 🏆 "${you.title}" with ${you.total} points on "${res.topic}". Think you've suffered more? 🥊`;
    return `I lost a Rant Duel 😭 Someone suffered more than me about "${res.topic}" (I scored ${you.total}). Your turn 🥊`;
  }

  $('#share-btn').addEventListener('click', () => {
    if (!lastResult) return;
    const url = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(shareText(lastResult)) + '&url=' + encodeURIComponent(location.origin);
    window.open(url, '_blank', 'noopener');
  });

  $('#download-btn').addEventListener('click', async () => {
    if (typeof html2canvas !== 'function') { $('#result-status').textContent = 'Image download is unavailable right now. Try a screenshot!'; return; }
    // The image library can't draw SVG flags, so turn each flag into a PNG first.
    const flags = [...$$('#scorecard img.flag')];
    const pngs = await Promise.all(flags.map((img) => new Promise((resolve) => {
      const w = img.offsetWidth || 20, h = img.offsetHeight || 15;
      const pic = new Image();
      pic.onload = () => {
        const c = document.createElement('canvas');
        c.width = w * 4; c.height = h * 4;
        c.getContext('2d').drawImage(pic, 0, 0, c.width, c.height);
        resolve({ src: c.toDataURL('image/png'), w, h });
      };
      pic.onerror = () => resolve(null);
      pic.src = img.src;
    })));
    const canvas = await html2canvas($('#scorecard'), {
      backgroundColor: '#14111c',
      scale: 2,
      onclone: (doc) => {
        doc.querySelectorAll('#scorecard img.flag').forEach((img, i) => {
          const p = pngs[i];
          if (!p) { img.remove(); return; }
          img.src = p.src;
          img.style.width = p.w + 'px';
          img.style.height = p.h + 'px';
          img.style.aspectRatio = 'auto';
        });
      }
    });
    const a = document.createElement('a');
    a.download = 'rant-duel-result.png';
    a.href = canvas.toDataURL('image/png');
    a.click();
  });

  $('#chat-btn').addEventListener('click', () => {
    socket.emit('want_chat');
    $('#chat-btn').disabled = true;
    $('#chat-btn').classList.remove('asked');
    $('#result-status').textContent = `Waiting for ${names[1 - me]} to tap chat too…`;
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

  // ---------- Support ----------
  // People in Pakistan see the bank QR first; everyone else sees Patreon first.
  if (!IN_PAKISTAN) $('#support-options').prepend($('#support-intl'));
  $$('[data-open-support]').forEach((b) => b.addEventListener('click', () => {
    $('#support-modal').hidden = false;
    $('#support-close').focus();
  }));
  $('#support-close').addEventListener('click', () => { $('#support-modal').hidden = true; });
  $('#support-modal').addEventListener('click', (e) => { if (e.target.id === 'support-modal') $('#support-modal').hidden = true; });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#support-modal').hidden = true; });

  // ---------- Report ----------
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-action]');
    if (!b) return;
    if (b.dataset.action === 'report') $('#report-modal').hidden = false;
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

  // ---------- Country flags ----------
  function flagEl(c) {
    if (!c || !/^[a-z]{2}$/.test(c.code)) return null;
    const img = document.createElement('img');
    img.className = 'flag';
    img.src = '/flags/' + c.code + '.svg';
    img.alt = c.name;
    img.title = c.name;
    return img;
  }
  function nameWithFlag(target, name, country) {
    const f = flagEl(country);
    target.replaceChildren(...(f ? [f] : []), document.createTextNode(name));
  }
  const showFlagBox = $('#show-flag');
  showFlagBox.checked = store.get('rd_flag', true);
  showFlagBox.addEventListener('change', () => store.set('rd_flag', showFlagBox.checked));
  socket.on('your_country', (c) => {
    const box = $('#my-flag');
    const f = flagEl(c);
    box.replaceChildren(...(f ? [f, document.createTextNode(c.name)] : [document.createTextNode('(couldn\'t tell your country)')]));
  });

  function ghostJudgeNote(stats) {
    const n = $('#ghost-note-judge');
    n.hidden = !isGhost;
    if (!isGhost) return;
    n.textContent = '🤖 Nobody is here to rate you, so the Auto-judge will rate your rant instead.' +
      (stats ? ` This rant was rated by ${stats.count} player${stats.count === 1 ? '' : 's'} before (average ${stats.avg}).` : '');
  }

  let countries = [null, null];
  let isGhost = false;
  function setupDuel(data) {
    me = data.you;
    names = data.names;
    countries = data.countries || [null, null];
    isGhost = !!data.ghost;
    clearTimeout(searchOfferTimer);
    if (pendingInvite) clearInvite('');
    $('#ghost-note-rant').hidden = !isGhost;
    $('#reaction-wrap').hidden = isGhost;
    $('#chat-btn').hidden = isGhost;
    $('#result-report').textContent = isGhost ? '🚩 Report this rant' : '🚩 Report this person';
    $('#report-title').textContent = isGhost ? 'Report this rant' : 'Report this person';
    setText('.topic-text', data.topic);
    nameWithFlag($('#vs-you'), names[me], countries[me]);
    nameWithFlag($('#vs-them'), isGhost ? 'Past ranter 👻' : names[1 - me], countries[1 - me]);
    nameWithFlag($('#hud-you'), names[me], countries[me]);
    nameWithFlag($('#hud-them'), isGhost ? 'Past ranter 👻' : names[1 - me], countries[1 - me]);
    nameWithFlag($('#chat-them'), names[1 - me], countries[1 - me]);
  }

  socket.on('matched', (data) => {
    lastResult = null;
    setupDuel(data);
    show('vs');
  });

  socket.on('phase', (p) => {
    switch (p.phase) {
      case 'rant':
        rantInput.value = '';
        rantInput.disabled = false;
        rantInput.dispatchEvent(new Event('input'));
        $('#rant-submit').disabled = false;
        $('#rant-status').textContent = isGhost ? '👻 The past ranter already finished theirs.' : '';
        show('rant');
        rantInput.focus();
        startTimer(p.seconds);
        break;
      case 'judge':
        $('#rate-my-rant').textContent = p.myRant;
        $('#rate-their-rant').textContent = p.theirRant;
        ghostJudgeNote(p.ghostStats);
        buildJudge();
        $('#rate-status').textContent = '';
        show('rate');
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
      judgement: ['#rate-status', `⚖️ ${names[1 - me]} has judged you. Your turn!`]
    };
    const m = msgs[what];
    if (!m) return;
    const status = $(m[0]);
    if (!status.textContent || status.textContent.startsWith('👀') || status.textContent.startsWith('⚖️')) status.textContent = m[1];
  });

  socket.on('reaction', floatEmoji);

  function showResult(res) {
    clearInterval(timerId);
    const isNew = !lastResult || lastResult.id !== res.id;
    lastResult = res;
    if (isNew) saveResult(res);
    renderScorecard(res);
    $('#chat-btn').disabled = false;
    $('#chat-btn').classList.remove('asked');
    $('#chat-cta-name').textContent = names[1 - me];
    $('#result-status').textContent = res.ghost
      ? 'That was a past ranter. Tap New duel to face someone live, or try another past ranter.'
      : 'Chat opens when you both tap it. Disappears after 5 minutes.';
    $('#chat-btn').hidden = !!res.ghost;
    show('result');
    if (isNew && res.winner === me) ['🏆', '🎉', '🥊'].forEach((e, i) => setTimeout(() => floatEmoji(e), i * 250));
  }
  socket.on('result', showResult);

  socket.on('chat_request', () => {
    $('#result-status').textContent = `💬 ${names[1 - me]} wants to chat! Tap the button to start.`;
    $('#chat-btn').classList.add('asked');
  });

  socket.on('chat_expired', () => {
    $('#chat-btn').disabled = true;
    if (current === 'result') $('#result-status').textContent = 'The chat window for this duel has closed.';
  });

  socket.on('chat_msg', (m) => addMsg(m.from === me ? 'you' : 'them', m.text));

  socket.on('opponent_left', ({ reason } = {}) => {
    if (current === 'result') {
      $('#chat-btn').disabled = true;
      $('#chat-btn').classList.remove('asked');
      $('#result-status').textContent = `${names[1 - me]} has left the arena.`;
    } else if (current === 'chat') {
      addMsg('sys', `${names[1 - me]} left the chat.`);
      $('#chat-input').disabled = true;
      clearInterval(timerId);
    } else if (DUEL_SCREENS.includes(current) || current === 'vs') {
      if (reason === 'skip') ended('⏭️', `${names[1 - me]} skipped`, 'Their loss. Find another duel and keep the rage going.');
      else ended('🏃', 'Your opponent ran away', `${names[1 - me]} left mid-duel. Clearly they couldn't handle your suffering.`);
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

  // ---------- Dropped connections ----------
  // Socket.IO reconnects by itself. While it does, show a small bar instead of an error.
  const LIVE_SCREENS = DUEL_SCREENS.concat(['vs', 'search', 'chat', 'result', 'invite']);
  function banner(text) {
    const b = $('#net-banner');
    b.textContent = text || '';
    b.hidden = !text;
  }

  socket.on('disconnect', (reason) => {
    if (reason === 'io server disconnect') return; // the server closed it on purpose (e.g. a ban)
    if (LIVE_SCREENS.includes(current)) banner('📡 Reconnecting…');
  });
  socket.io.on('reconnect_failed', () => banner('📡 Can\'t reach the arena. Check your internet.'));

  socket.on('session', ({ resumed, invite }) => {
    banner('');
    if (resumed) return; // 'resume' puts you back where you were
    if (current === 'invite') {
      if (!invite) ended('⌛', 'Your challenge link expired', 'You were away too long, or the link ran out. Make a new one!');
      return;
    }
    if (current === 'search' && lastSearch) {
      socket.emit('find_duel', withPlayer(lastSearch)); // back in the queue
    } else if (DUEL_SCREENS.includes(current) || current === 'vs' || current === 'chat') {
      ended('📡', 'The duel ended while you were away', 'You were gone for more than a minute, so the duel was closed. Start a new one!');
    } else if (current === 'result') {
      $('#chat-btn').disabled = true;
      $('#chat-btn').classList.remove('asked');
      $('#result-status').textContent = `${names[1 - me]} has moved on.`;
    }
  });

  socket.on('resume', (st) => {
    banner('');
    setupDuel(st);
    switch (st.phase) {
      case 'vs':
        show('vs');
        break;
      case 'rant':
        if (current !== 'rant') { rantInput.value = ''; $('#rant-status').textContent = ''; }
        if (st.myRant !== null) {
          rantInput.value = st.myRant;
          rantInput.disabled = true;
          $('#rant-submit').disabled = true;
          $('#rant-status').textContent = 'Rant locked in. Waiting for your opponent to finish…';
        } else {
          rantInput.disabled = false;
          $('#rant-submit').disabled = false;
        }
        rantInput.dispatchEvent(new Event('input'));
        show('rant');
        startTimer(st.seconds);
        break;
      case 'judge':
        $('#rate-my-rant').textContent = st.myRant || '';
        $('#rate-their-rant').textContent = st.theirRant || '';
        ghostJudgeNote(st.ghostStats);
        if (current !== 'rate') { buildJudge(); $('#rate-status').textContent = ''; }
        if (st.rated) {
          $$('#levels button').forEach((b) => { b.disabled = true; });
          $('#rate-submit').disabled = true;
          $('#rate-submit').textContent = 'Submitted ✓';
          $('#rate-status').textContent = 'Rating sent. Waiting for them to rate you…';
        }
        show('rate');
        startTimer(st.seconds);
        break;
      case 'result':
        if (st.result) showResult(st.result);
        if (st.chatWanted) {
          $('#chat-btn').disabled = true;
          $('#result-status').textContent = `Waiting for ${names[1 - me]} to tap chat too…`;
        } else if (st.theyWantChat) {
          $('#chat-btn').classList.add('asked');
          $('#result-status').textContent = `💬 ${names[1 - me]} wants to chat! Tap the button to start.`;
        }
        break;
      case 'chat':
        if (current !== 'chat') $('#chat-log').replaceChildren();
        addMsg('sys', 'You\'re back! Messages sent while you were away were missed.');
        $('#chat-input').disabled = false;
        show('chat');
        startTimer(st.seconds, $('#chat-timer'));
        break;
    }
  });

  socket.on('opponent_away', ({ seconds }) => {
    const msg = `⏸ ${names[1 - me]}'s connection dropped. Waiting up to ${seconds}s for them…`;
    if (current === 'chat') addMsg('sys', msg); else banner(msg);
  });
  socket.on('opponent_back', () => {
    banner('');
    if (current === 'chat') addMsg('sys', `${names[1 - me]} is back.`);
    else floatEmoji('👋');
  });

  // Coming back to the tab: reconnect straight away instead of waiting for the next retry.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !socket.connected && store.get('rd_agreed', false)) socket.connect();
  });

  // ---------- Start ----------
  if (store.get('rd_agreed', false)) { socket.connect(); goHome(); }
  else show('gate');
})();
