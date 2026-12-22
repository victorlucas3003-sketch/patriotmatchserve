'use strict';

/* ============================================================
   PatriotMatch — backend LOCAL para o APK (modo offline)
   Roda inteiro dentro do celular (localStorage). Mesmo
   comportamento do server.js: contas, curtidas, matches,
   chat de verdade entre contas e a frase do match.
   Ativado apenas quando window.PM_EMBEDDED = 1 (versão APK).
   ============================================================ */
(function () {
  const DB_KEY = 'pm_local_db';

  /* ---------- storage ---------- */
  function load() {
    try {
      const raw = localStorage.getItem(DB_KEY);
      if (raw) return shape(JSON.parse(raw));
    } catch (e) { /* db corrompido — recria */ }
    return shape({});
  }
  function shape(d) {
    d = d || {};
    d.users = d.users || {};
    d.swipes = d.swipes || [];
    d.matches = d.matches || [];
    d.messages = d.messages || [];
    d.sessions = d.sessions || {};
    d.reports = d.reports || [];
    return d;
  }
  let db = load();

  function save() {
    try { localStorage.setItem(DB_KEY, JSON.stringify(db)); }
    catch (e) { /* quota cheia — segue */ }
  }

  /* ---------- helpers ---------- */
  let seq = 0;
  const newId = p => p + '_' + Date.now().toString(36) + '_' + (seq++).toString(36) +
    Math.random().toString(36).slice(2, 7);
  const now = () => Date.now();

  function hashPass(pw, salt) {
    // simples e suficiente pra modo local (sem crypto pesado no WebView)
    let h1 = 0x811c9dc5, h2 = 0x1000193;
    const s = salt + '::' + pw;
    for (let i = 0; i < s.length; i++) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 + s.charCodeAt(i) * (i + 7), 0x85ebca6b) >>> 0;
    }
    return (h1.toString(36) + h2.toString(36));
  }

  const LIKE_LIMIT = 37, AD_REWARD = 10, AD_REWARD_MAX = 50;
  const PREMIUM_DAYS = 30, DAY_MS = 24 * 3600 * 1000;
  const isPremium = u => !!(u && (u.premium === true || (u.premiumUntil || 0) > Date.now()));
  const premiumDaysLeft = u => {
    if (!u) return 0;
    if (u.premium === true && !u.premiumUntil) return -1;
    return Math.max(0, Math.ceil(((u.premiumUntil || 0) - Date.now()) / DAY_MS));
  };
  const dayKey = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

  function distKm(a, b) {
    if (!a || !b || a.lat == null || b.lat == null) return null;
    const R = 6371, r = Math.PI / 180;
    const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
    const s = Math.sin(dLat / 2) ** 2 +
      Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * R * Math.asin(Math.sqrt(s)) * 10) / 10;
  }

  const userById = id => db.users[id] || null;

  function userByName(name) {
    const n = String(name || '').trim().toLowerCase();
    for (const id in db.users) if (db.users[id].username === n) return db.users[id];
    return null;
  }

  function pubUser(u, me) {
    if (!u) return null;
    return {
      id: u.id, name: u.name, age: u.age, gender: u.gender,
      ideology: u.ideology || 'outro',
      city: u.city || '', bio: u.bio || '', interests: u.interests || [],
      photo: u.photo || null, premium: isPremium(u),
      online: (now() - (u.lastActive || 0)) < 5 * 60 * 1000,
      distanceKm: me ? distKm({ lat: me.lat, lng: me.lng }, u) : null
    };
  }

  function seekOk(a, b) {
    const wants = (x, g) => x.seeking === 'both' || x.seeking === g;
    return wants(a, b.gender) && wants(b, a.gender);
  }

  function findMatch(x, y) {
    return db.matches.find(m =>
      (m.a === x.id && m.b === y.id) || (m.a === y.id && m.b === x.id)) || null;
  }

  function createMatch(x, y) {
    const m = { id: newId('m'), a: x.id, b: y.id, ts: now(), read: { [x.id]: 0, [y.id]: 0 } };
    db.matches.push(m);
    return m;
  }

  /* perfis de exemplo (bots) foram removidos: só contas de verdade.
     isso também apaga os demos que ficaram salvos de versões antigas */
  function purgeDemo() {
    let dirty = false;
    for (const id of Object.keys(db.users)) {
      if (!db.users[id].demo) continue;
      delete db.users[id];
      dirty = true;
      db.swipes = db.swipes.filter(x => x.from !== id && x.to !== id);
      const gone = db.matches.filter(m => m.a === id || m.b === id).map(m => m.id);
      db.matches = db.matches.filter(m => !gone.includes(m.id));
      db.messages = db.messages.filter(x => !gone.includes(x.matchId));
    }
    if (dirty) { for (const id in db.users) delete db.users[id].demo; save(); }
  }

  /* ---------- limite de likes + anúncio ---------- */
  function likeState(u) {
    const today = dayKey();
    if (u.likeDay !== today) { u.likeDay = today; u.likesUsed = 0; u.bonusLikes = 0; u.adsWatched = 0; }
    const bonus = u.bonusLikes || 0, used = u.likesUsed || 0;
    const prem = isPremium(u);
    return {
      limit: LIKE_LIMIT, used, bonus,
      remaining: prem ? -1 : Math.max(0, LIKE_LIMIT + bonus - used),
      premium: prem, boost: prem, premiumDaysLeft: premiumDaysLeft(u),
      adReward: AD_REWARD, adMax: AD_REWARD_MAX, adsWatched: u.adsWatched || 0,
      canWatchAd: !prem && (u.adsWatched || 0) * AD_REWARD < AD_REWARD_MAX
    };
  }
  function consumeLike(u) {
    const st = likeState(u);
    if (st.premium) { u.likesUsed = (u.likesUsed || 0) + 1; return st; }
    if (st.remaining <= 0) throw new Error('Seus ' + LIKE_LIMIT + ' likes de hoje acabaram. Assista um anúncio pra ganhar +' + AD_REWARD + ' ou volte amanhã.');
    u.likesUsed = (u.likesUsed || 0) + 1;
    return likeState(u);
  }

  /* ---------- sessões ---------- */
  function createSession(user) {
    const token = newId('t');
    db.sessions[token] = { userId: user.id, ts: now() };
    user.lastActive = now();
    save();
    return token;
  }
  function auth(token) {
    if (!token) return null;
    const s = db.sessions[token];
    if (!s) return null;
    const u = userById(s.userId);
    if (!u) return null;
    if (now() - (u.lastActive || 0) > 30000) { u.lastActive = now(); save(); }
    return { token, user: u };
  }

  /* ---------- validação ---------- */
  function validUserPayload(b, isReg) {
    const out = {};
    if (isReg) {
      const username = String(b.username || '').trim().toLowerCase();
      if (!/^[a-z0-9_]{3,20}$/.test(username)) throw new Error('Usuário: 3–20 caracteres (letras, números, _).');
      if (userByName(username)) throw new Error('Esse usuário já está em uso.');
      out.username = username;
      const pw = String(b.password || '');
      if (pw.length < 4) throw new Error('Senha precisa de pelo menos 4 caracteres.');
      out.salt = newId('s');
      out.hash = hashPass(pw, out.salt);
    }
    if (b.name !== undefined) {
      const name = String(b.name || '').trim();
      if (name.length < 2 || name.length > 40) throw new Error('Nome precisa ter 2–40 caracteres.');
      out.name = name;
    }
    if (b.age !== undefined) {
      const age = Number(b.age);
      if (!Number.isFinite(age) || age < 18 || age > 99) throw new Error('Idade precisa ser entre 18 e 99.');
      out.age = Math.round(age);
    }
    if (b.gender !== undefined) {
      if (b.gender !== 'm' && b.gender !== 'f') throw new Error('Gênero inválido.');
      out.gender = b.gender;
    }
  if (b.seeking !== undefined) {
    if (!['m', 'f', 'both'].includes(b.seeking)) throw new Error('Interesse inválido.');
    out.seeking = b.seeking;
  }
  if (b.ideology !== undefined) {
    const ok = ['liberal', 'neocon', 'paleocon', 'libertario', 'outro'];
    if (!ok.includes(b.ideology)) throw new Error('Ideologia inválida.');
    out.ideology = b.ideology;
  }
    if (b.city !== undefined) out.city = String(b.city || '').trim().slice(0, 40);
    if (b.bio !== undefined) out.bio = String(b.bio || '').trim().slice(0, 300);
    if (b.interests !== undefined) {
      if (!Array.isArray(b.interests)) throw new Error('Interesses inválidos.');
      out.interests = b.interests.map(s => String(s).trim().slice(0, 24)).filter(Boolean).slice(0, 8);
    }
    if (b.photo !== undefined) {
      if (b.photo === null) out.photo = null;
      else {
        const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(typeof b.photo === 'string' ? b.photo : '');
        if (!m) throw new Error('Foto inválida — envie uma imagem JPEG ou PNG.');
        if (b.photo.length > 900000) throw new Error('Foto muito grande — reduza a imagem.');
        out.photo = 'data:image/' + m[1] + ';base64,' + m[2];
      }
    }
    if (b.lat !== undefined && b.lng !== undefined) {
      const lat = Number(b.lat), lng = Number(b.lng);
      if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
        out.lat = lat; out.lng = lng;
      }
    }
    return out;
  }

  const HOME = { lat: -23.995, lng: -46.401 }; // Praia Grande

  /* ---------- rotas ---------- */
  const routes = {};

  routes['POST /api/register'] = (body) => {
    const p = validUserPayload(body, true);
    for (const k of ['name', 'age', 'gender', 'seeking', 'ideology']) {
      if (p[k] === undefined) throw new Error('Preencha todos os campos obrigatórios.');
    }
    const id = newId('u');
    const user = {
      id, username: p.username, salt: p.salt, hash: p.hash,
      name: p.name, age: p.age, gender: p.gender, seeking: p.seeking,
      ideology: p.ideology,
      city: p.city || 'Praia Grande', bio: p.bio || '',
      interests: p.interests || [], photo: null,
      lat: p.lat != null ? p.lat : HOME.lat,
      lng: p.lng != null ? p.lng : HOME.lng,
      hasLoc: p.lat != null,
      guest: false,
      lastActive: now(), createdAt: now()
    };
    db.users[id] = user;
    const token = createSession(user);
    return { token, user: pubUser(user, user), me: pubUser(user, user) };
  };

  routes['POST /api/login'] = (body) => {
    const username = String(body.username || '').trim().toLowerCase();
    const user = userByName(username);
    if (!user || !user.hash || user.hash !== hashPass(String(body.password || ''), user.salt)) {
      throw new Error('Usuário ou senha incorretos.');
    }
    const token = createSession(user);
    return { token, user: pubUser(user, user) };
  };

  routes['POST /api/guest'] = () => {
    const id = newId('u');
    const n = Math.floor(1000 + Math.random() * 9000);
    const user = {
      id, username: 'guest_' + n + '_' + id.slice(-4), salt: '', hash: '',
      name: 'Visitante ' + n,
      age: 22 + Math.floor(Math.random() * 15),
      gender: Math.random() < 0.5 ? 'm' : 'f',
      seeking: 'both',
      city: 'Praia Grande', bio: 'Só dando uma olhadinha por aqui 👀',
      interests: [], photo: null,
      lat: HOME.lat, lng: HOME.lng, hasLoc: false,
      guest: true,
      lastActive: now(), createdAt: now()
    };
    db.users[id] = user;
    const token = createSession(user);
    return { token, user: pubUser(user, user) };
  };

  routes['POST /api/logout'] = (body, ctx) => {
    if (ctx) delete db.sessions[ctx.token];
    save();
    return { ok: true };
  };

  const meView = u => Object.assign(pubUser(u, u), {
    username: u.username, lat: u.lat, lng: u.lng, hasLoc: !!u.hasLoc,
    seeking: u.seeking, gender: u.gender, guest: !!u.guest, admin: false,
    premium: isPremium(u), premiumUntil: u.premiumUntil || 0, premiumDaysLeft: premiumDaysLeft(u)
  });

  routes['GET /api/me'] = (body, ctx) => ({ user: pubUser(ctx.user, ctx.user), me: meView(ctx.user), likes: likeState(ctx.user) });

  routes['PUT /api/me'] = (body, ctx) => {
    const u = ctx.user;
    const p = validUserPayload(body, false);
    Object.assign(u, p);
    if (p.lat != null) u.hasLoc = true;
    u.lastActive = now();
    save();
    return { user: pubUser(u, u), me: meView(u), likes: likeState(u) };
  };

  routes['GET /api/feed'] = (body, ctx, q) => {
    const me = ctx.user;
    const minAge = Math.max(18, Number(q.minAge) || 18);
    const maxAge = Math.min(99, Number(q.maxAge) || 99);
    const maxKm = Number(q.km) > 0 ? Number(q.km) : Infinity;
    const gender = ['m', 'f'].includes(q.gender) ? q.gender : null;
    const ideo = ['liberal', 'neocon', 'paleocon', 'libertario', 'outro'].includes(q.ideologia)
      ? q.ideologia : null;

    const mySwipes = new Set(db.swipes.filter(s => s.from === me.id).map(s => s.to));
    let list = Object.values(db.users).filter(u => {
      if (u.id === me.id || u.guest) return false;
      if (mySwipes.has(u.id)) return false;
      if (u.age < minAge || u.age > maxAge) return false;
      if (gender && u.gender !== gender) return false;
      if (ideo && (u.ideology || 'outro') !== ideo) return false;
      if (!seekOk(me, u)) return false;
      return true;
    });
    list = list.map(u => pubUser(u, me));
    list = list.filter(u => u.distanceKm === null || u.distanceKm <= maxKm);
    list.sort((a, b) => (Number(b.premium) - Number(a.premium)) ||
      ((a.distanceKm ?? 9999) - (b.distanceKm ?? 9999)));
    return { users: list.slice(0, 60) };
  };

  function matchInfo(m, me) {
    const otherId = m.a === me.id ? m.b : m.a;
    const other = userById(otherId);
    const msgs = db.messages.filter(x => x.matchId === m.id);
    const last = msgs[msgs.length - 1];
    const unread = msgs.filter(x => x.from !== me.id && x.ts > (m.read[me.id] || 0)).length;
    return {
      id: m.id, ts: m.ts, user: pubUser(other, me),
      last: last ? last.text : '', lastTs: last ? last.ts : m.ts, unread
    };
  }

  routes['POST /api/swipe'] = (body, ctx) => {
    const me = ctx.user;
    const target = userById(body.targetId);
    const action = body.action;
    if (!target || target.id === me.id) throw new Error('Perfil inválido.');
    if (!['like', 'pass', 'super'].includes(action)) throw new Error('Ação inválida.');
    if (target.guest) throw new Error('Perfil inválido.');

    const existing = db.swipes.find(s => s.from === me.id && s.to === target.id);
    if (existing) existing.action = action;
    else db.swipes.push({ id: newId('s'), from: me.id, to: target.id, action, ts: now() });
    const limits = action === 'pass' ? likeState(me) : consumeLike(me);

    let match = null;
    if (action !== 'pass') {
      const back = db.swipes.find(s => s.from === target.id && s.to === me.id && s.action !== 'pass');
      if (back) {
        match = findMatch(me, target) || createMatch(me, target);
      }
    }
    save();
    return { ok: true, match: match ? matchInfo(match, me) : null, phrase: match ? 'haha boa sorte tá 🆗' : null, likes: limits };
  };

  routes['GET /api/likes'] = (body, ctx) => {
    const me = ctx.user;
    const likedMe = db.swipes.filter(s => s.to === me.id && s.action !== 'pass').sort((a, b) => b.ts - a.ts);
    const out = [];
    for (const s of likedMe) {
      const u = userById(s.from);
      if (!u || u.id === me.id || u.guest) continue;
      const iLiked = db.swipes.some(x => x.from === me.id && x.to === u.id && x.action !== 'pass');
      const m = findMatch(me, u);
      out.push(Object.assign(pubUser(u, me), { likedTs: s.ts, iLiked: !!iLiked, matched: !!m }));
    }
    return { users: out };
  };

  routes['GET /api/matches'] = (body, ctx) => {
    const me = ctx.user;
    const list = db.matches.filter(m => m.a === me.id || m.b === me.id)
      .map(m => matchInfo(m, me)).sort((a, b) => b.lastTs - a.lastTs);
    return { matches: list };
  };

  routes['GET /api/messages'] = (body, ctx, q) => {
    const me = ctx.user;
    const m = db.matches.find(x => x.id === q.matchId);
    if (!m || (m.a !== me.id && m.b !== me.id)) throw new Error('Match não encontrado.');
    const otherId = m.a === me.id ? m.b : m.a;
    m.read[me.id] = now();
    save();
    return {
      messages: db.messages.filter(x => x.matchId === m.id).sort((a, b) => a.ts - b.ts),
      other: pubUser(userById(otherId), me)
    };
  };

  routes['POST /api/messages'] = (body, ctx) => {
    const me = ctx.user;
    const m = db.matches.find(x => x.id === body.matchId);
    if (!m || (m.a !== me.id && m.b !== me.id)) throw new Error('Match não encontrado.');
    const text = String(body.text || '').trim().slice(0, 500);
    if (!text) throw new Error('Mensagem vazia.');
    const msg = { id: newId('msg'), matchId: m.id, from: me.id, text, ts: now() };
    db.messages.push(msg);
    m.read[me.id] = now();
    save();

    return { message: msg };
  };

  routes['GET /api/updates'] = (body, ctx) => {
    const me = ctx.user;
    const likes = db.swipes.filter(s => s.to === me.id && s.action !== 'pass').length;
    const myMatches = db.matches.filter(m => m.a === me.id || m.b === me.id);
    let unread = 0;
    for (const m of myMatches) {
      unread += db.messages.filter(x => x.matchId === m.id && x.from !== me.id && x.ts > (m.read[me.id] || 0)).length;
    }
    return { likes, matches: myMatches.length, unread };
  };

  routes['GET /api/limits'] = (body, ctx) => ({ likes: likeState(ctx.user) });

  routes['GET /api/premium'] = (body, ctx) => ({
    premium: isPremium(ctx.user), daysLeft: premiumDaysLeft(ctx.user),
    price: 'R$ 19,90', pix: '',
    benefits: ['Likes ILIMITADOS (sem os 37 por dia)',
      'BOOST: seu perfil aparece primeiro no feed da sua região',
      'Selo Premium no seu perfil', 'Veja quem já te curtiu',
      'Filtro por ideologia liberado']
  });

  routes['POST /api/redeem'] = (body, ctx) => {
    const u = ctx.user;
    const code = String(body.code || '').trim().toUpperCase();
    if (!code) throw new Error('Digite o código de ativação.');
    throw new Error('Código só funciona com o app online (precisa do servidor).');
  };

  routes['POST /api/adwatch'] = (body, ctx) => {
    const u = ctx.user;
    likeState(u);
    u.adsWatched = u.adsWatched || 0;
    if (u.adsWatched * AD_REWARD >= AD_REWARD_MAX) throw new Error('Você já ganhou o máximo de bônus por hoje (' + AD_REWARD_MAX + ' likes extras).');
    u.adsWatched += 1;
    u.bonusLikes = (u.bonusLikes || 0) + AD_REWARD;
    save();
    return { ok: true, gained: AD_REWARD, likes: likeState(u) };
  };

  const REPORT_REASONS = ['perfil_falso', 'foto_ruim', 'assedio', 'golpe', 'menor', 'discurso_odio', 'outro'];
  routes['POST /api/report'] = (body, ctx) => {
    const me = ctx.user;
    const target = userById(body.targetId);
    if (!target || target.id === me.id) throw new Error('Perfil inválido.');
    if (!REPORT_REASONS.includes(body.reason)) throw new Error('Motivo inválido.');
    if (db.reports.some(r => r.by === me.id && r.targetId === target.id)) throw new Error('Você já denunciou este perfil.');
    db.reports.push({ id: newId('r'), by: me.id, targetId: target.id, targetName: target.name,
      reason: body.reason, note: String(body.note || '').slice(0, 300), ts: now(), status: 'aberta' });
    save();
    return { ok: true, message: 'Denúncia registrada. Obrigado por ajudar a manter o app seguro.' };
  };

  routes['POST /api/deleteAccount'] = (body, ctx) => {
    const u = ctx.user;
    if (body.confirm !== true) throw new Error('Confirmação necessária.');
    if (!u.guest) {
      if (!body.password) throw new Error('Digite sua senha pra confirmar a exclusão.');
      if (!u.hash || u.hash !== hashPass(String(body.password), u.salt)) throw new Error('Senha incorreta.');
    }
    const id = u.id;
    delete db.users[id];
    db.swipes = db.swipes.filter(x => x.from !== id && x.to !== id);
    const mine = new Set(db.matches.filter(m => m.a === id || m.b === id).map(m => m.id));
    db.matches = db.matches.filter(m => !mine.has(m.id));
    db.messages = db.messages.filter(x => !mine.has(x.matchId));
    db.reports = db.reports.filter(r => r.by !== id && r.targetId !== id);
    for (const tk in db.sessions) if (db.sessions[tk].userId === id) delete db.sessions[tk];
    save();
    return { ok: true };
  };

  routes['GET /api/admin'] = () => { throw new Error('Painel do administrador só existe no servidor online.'); };
  routes['POST /api/admin/action'] = () => { throw new Error('Painel do administrador só existe no servidor online.'); };

  routes['GET /api/ping'] = () => ({ ok: true, ts: now() });
  routes['GET /api/version'] = () => ({ version: 4 });

  /* ---------- interface pro app.js ---------- */
  window.LocalBackend = {
    // disponível = versão APK (tem backend local embutido)
    available() { return !!window.PM_EMBEDDED; },
    // ativo = APK e não apontando pra um servidor remoto
    active() {
      return !!(window.PM_EMBEDDED && !String(localStorage.getItem('pm_server') || '').trim());
    },
    async handle(method, fullPath, body, token) {
      try {
        purgeDemo();

        const key = method.toUpperCase() + ' ' + fullPath.split('?')[0];
        const handler = routes[key];
        if (!handler) return { ok: false, status: 404, data: { error: 'Rota não encontrada.' } };

        const q = {};
        const qi = fullPath.indexOf('?');
        if (qi >= 0) {
          new URLSearchParams(fullPath.slice(qi + 1)).forEach((v, k) => { q[k] = v; });
        }

        const isPublic = ['POST /api/register', 'POST /api/login', 'POST /api/guest',
          'GET /api/ping', 'GET /api/version'].includes(key);
        let ctx = null;
        if (!isPublic) {
          ctx = auth(token);
          if (!ctx) return { ok: false, status: 401, data: { error: 'Sessão expirada. Entre novamente.' } };
        }

        const data = handler(body || {}, ctx, q);
        return { ok: true, status: 200, data };
      } catch (e) {
        return { ok: false, status: 400, data: { error: e.message || 'Erro inesperado.' } };
      }
    }
  };
})();
