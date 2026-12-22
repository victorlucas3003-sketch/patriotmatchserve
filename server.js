'use strict';

/* ============================================================
   PatriotMatch — servidor Node.js puro (sem dependências)
   Contas reais, curtidas, matches, chat online e localização.
   ============================================================ */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Client } = require('pg');
let pgClient = null;
let releaseQueue = Promise.resolve();

const PORT = Number(process.env.PORT || 8080);
const PUB = path.join(__dirname, 'public');
// No executável (.exe) o __dirname é só-leitura (snapshot) — os dados
// salvam na pasta do usuário. Desenvolvendo, salva em ./data normal.
const isPkg = typeof process.pkg !== 'undefined';
const DATA = isPkg ? path.join(os.homedir(), 'PatriotMatch') : path.join(__dirname, 'data');
const DB_PATH = path.join(DATA, 'db.json');
const HOME = { lat: -23.995, lng: -46.401 }; // Praia Grande/SP como padrão
const VERSION = 9;

/* limites de curtidas (regra de negócio) */
const LIKE_LIMIT = 37;              // curtidas grátis por dia
const AD_REWARD = 10;               // cada anúncio assistido dá +10
const AD_REWARD_MAX = 50;           // teto de bônus por dia (anti-abuso)
const DAY_MS = 24 * 3600 * 1000;
const PREMIUM_DAYS = 30;            // dias de cada ativação
const PREMIUM_PRICE = 'R$ 19,90';   // só texto informativo no app
// chave PIX que aparece pro usuário pagar (troque pela sua no PM_PIX)
const PIX_KEY = process.env.PM_PIX || '';

function isPremium(u) {
  return !!(u && (u.premium === true || (u.premiumUntil || 0) > Date.now()));
}
function premiumDaysLeft(u) {
  if (!u) return 0;
  if (u.premium === true && !u.premiumUntil) return -1; // vitalício/vital
  return Math.max(0, Math.ceil(((u.premiumUntil || 0) - Date.now()) / DAY_MS));
}
// horário de Brasília (o "dia" do limite vira à meia-noite do Brasil)
const dayKey = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10);

/* administradores: define por variável de ambiente PM_ADMIN (usuário1,usuário2).
   Vazio = ninguém é admin. O admin é identificado pelo nome de usuário. */
const ADMINS = String(process.env.PM_ADMIN || '')
  .split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
const isAdmin = u => !!u && (u.admin === true || (process.env.NODE_ENV !== 'production' && ADMINS.includes(String(u.username || '').toLowerCase()))); // bumpa junto com APP_VERSION no app.js (auto-update)

/* ---------------- persistência ---------------- */
function shape(d) {
  d = d || {};
  d.users = d.users || {};
  d.swipes = d.swipes || [];
  d.matches = d.matches || [];
  d.messages = d.messages || [];
  d.sessions = d.sessions || {};
  d.reports = d.reports || [];
  d.codes = d.codes || [];
  d.admins = d.admins || {};
  return d;
}

// O serviço remoto não usa arquivos locais: Render pode apagá-los a qualquer reinício.
let db = shape({});
function save() { /* persistido atomicamente antes da resposta HTTP */ }
async function setupDatabase() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL é obrigatória.');
  pgClient = new Client({ connectionString: process.env.DATABASE_URL });
  await pgClient.connect();
  // Uma única instância: snapshots em memória não suportam múltiplas réplicas.
  const lock = await pgClient.query('SELECT pg_try_advisory_lock(123984112, 765001) AS locked');
  if (!lock.rows[0].locked) throw new Error('Já existe uma instância usando este banco.');
  pgClient.on('error', err => { console.error('Conexão com banco perdida:', err.message); process.exit(1); });
  await pgClient.query('CREATE TABLE IF NOT EXISTS patriotmatch_state (id INTEGER PRIMARY KEY, state JSONB NOT NULL)');
  await pgClient.query("INSERT INTO patriotmatch_state(id, state) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING");
  const result = await pgClient.query('SELECT state FROM patriotmatch_state WHERE id=1');
  db = shape(result.rows[0].state);
}
async function persistDatabase() {
  await pgClient.query('UPDATE patriotmatch_state SET state=$1::jsonb WHERE id=1', [JSON.stringify(db)]);
}
function lockCheck() {
  const lockPath = path.join(DATA, '.lock');
  try {
    fs.mkdirSync(DATA, { recursive: true });
    if (fs.existsSync(lockPath)) {
      const pid = Number(fs.readFileSync(lockPath, 'utf8').trim());
      let alive = false;
      try { if (pid) { process.kill(pid, 0); alive = pid !== process.pid; } } catch (e) { alive = false; }
      if (alive) {
        console.error('\n  ⚠️  Já existe um PatriotMatch aberto (pid ' + pid + ').');
        console.error('     Feche o outro programa antes de abrir de novo.\n');
        process.exit(1);
      }
    }
    fs.writeFileSync(lockPath, String(process.pid));
    process.on('exit', () => { try { if (fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockPath); } catch (e) {} });
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));
  } catch (e) { /* sem lock, segue */ }
}
// O lock de instância é mantido no PostgreSQL, não em arquivo local.

/* ---------------- helpers ---------------- */
const newId = p => p + '_' + crypto.randomBytes(6).toString('hex');
const now = () => Date.now();

function hashPass(pw, salt) {
  return crypto.scryptSync(String(pw), salt, 64).toString('hex');
}
function checkPass(pw, salt, hash) {
  // BUGFIX: comparava o tamanho do hex (128) com o do buffer (64) e
  // sempre dava falso — ou seja, ninguém conseguia logar.
  const a = Buffer.from(String(hash || ''), 'hex');
  const b = Buffer.from(hashPass(pw, salt), 'hex');
  if (!a.length || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function distKm(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return null;
  const R = 6371, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(s)) * 10) / 10;
}

function userById(id) { return db.users[id] || null; }

function userByName(name) {
  const n = String(name || '').trim().toLowerCase();
  for (const id in db.users) {
    if (db.users[id].username === n) return db.users[id];
  }
  return null;
}

function pubUser(u, me) {
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    age: u.age,
    gender: u.gender,
    ideology: u.ideology || 'outro',
    city: u.city || '',
    bio: u.bio || '',
    interests: u.interests || [],
    photo: u.photo || null,
    verified: !!u.verified,
    premium: isPremium(u),
    online: (now() - (u.lastActive || 0)) < 5 * 60 * 1000,
    distanceKm: me ? distKm({ lat: me.lat, lng: me.lng }, u) : null
  };
}

function seekOk(a, b) {
  // a quer o gênero de b e b quer o gênero de a
  const wants = (x, g) => x.seeking === 'both' || x.seeking === g;
  return wants(a, b.gender) && wants(b, a.gender);
}

function findMatch(x, y) {
  return db.matches.find(m =>
    (m.a === x.id && m.b === y.id) || (m.a === y.id && m.b === x.id)) || null;
}

function createMatch(x, y) {
  const m = {
    id: newId('m'), a: x.id, b: y.id, ts: now(),
    read: { [x.id]: 0, [y.id]: 0 }
  };
  db.matches.push(m);
  return m;
}

/* Perfis de exemplo (bots) foram REMOVIDOS: só gente de verdade no app. */

/* manutenção periódica: sem isso o banco cresce sem parar e o servidor
   fica lento com o tempo (visita anônima abandonada, sessão velha etc.) */
function maintenance() {
  const t = now();
  let dirty = false;
  // sessões com mais de 7 dias
  for (const tk in db.sessions) {
    if (t - (db.sessions[tk].ts || 0) > 7 * 24 * 3600 * 1000) { delete db.sessions[tk]; dirty = true; }
  }
  // contas de visitante sem nenhuma curtida/match, paradas há mais de 48h
  const active = new Set();
  db.swipes.forEach(s => { active.add(s.from); active.add(s.to); });
  db.matches.forEach(m => { active.add(m.a); active.add(m.b); });
  for (const id in db.users) {
    const u = db.users[id];
    if (u.guest && !active.has(id) && t - (u.lastActive || 0) > 48 * 3600 * 1000) {
      delete db.users[id]; dirty = true;
    }
  }
  // mensagens de matches que não existem mais
  const matchIds = new Set(db.matches.map(m => m.id));
  const before = db.messages.length;
  db.messages = db.messages.filter(x => matchIds.has(x.matchId));
  if (db.messages.length !== before) dirty = true;
  if (dirty) save();
}
// Sem temporizador externo: alterações são feitas dentro das requisições serializadas.

// poda sessões velhas
for (const t in db.sessions) {
  if (now() - db.sessions[t].ts > 7 * 24 * 3600 * 1000) delete db.sessions[t];
}

/* ---------------- auth ---------------- */
function auth(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return null;
  const s = db.sessions[token];
  if (!s) return null;
  const u = userById(s.userId);
  if (!u) return null;
  if (now() - (u.lastActive || 0) > 30000) { u.lastActive = now(); save(); }
  return { token, user: u };
}

function createSession(user) {
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = { userId: user.id, ts: now() };
  user.lastActive = now();
  save();
  return token;
}

/* ---------------- proteção contra sobrecarga ---------------- */
// janela deslizante simples por chave (IP / token). Sem dependências.
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const t = now();
  let b = buckets.get(key);
  if (!b || t - b.start > windowMs) { b = { start: t, n: 0 }; buckets.set(key, b); }
  b.n++;
  // limpa o mapa de vez em quando pra não crescer sem fim
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (t - v.start > windowMs) buckets.delete(k);
  }
  return b.n <= max;
}

// limites por rota: [máx, janela em ms]
const RATE = {
  'POST /api/recovery/request': [8, 60 * 60 * 1000],
  'POST /api/recovery/reset': [20, 60 * 60 * 1000],
  'POST /api/email': [10, 60 * 60 * 1000],
  'POST /api/register': [40, 10 * 60 * 1000],  // 40 / 10 min por IP (rede inteira)
  'POST /api/login': [60, 5 * 60 * 1000],      // 60 tentativas / 5 min por IP
  'POST /api/guest': [60, 10 * 60 * 1000],
  'GET /api/feed': [90, 60 * 1000],
  'POST /api/swipe': [240, 60 * 1000],         // ~4 por segundo: uso humano normal
  'GET /api/likes': [60, 60 * 1000],
  'GET /api/matches': [60, 60 * 1000],
  'GET /api/messages': [180, 60 * 1000],
  'POST /api/messages': [40, 60 * 1000],       // anti-flood de chat
  'PUT /api/me': [20, 10 * 60 * 1000],         // troca de foto/perfil: 20 / 10 min
  'GET /api/updates': [120, 60 * 1000],
  'GET /api/limits': [120, 60 * 1000],
  'POST /api/adwatch': [20, 60 * 60 * 1000],
  'POST /api/report': [20, 60 * 60 * 1000],
  'POST /api/deleteAccount': [3, 60 * 60 * 1000],
  'POST /api/redeem': [10, 60 * 60 * 1000],
  'GET /api/premium': [60, 60 * 1000],
  'GET /api/admin': [60, 60 * 1000],
  'POST /api/admin/action': [120, 60 * 1000]
};

// limite de corpo por rota (evita upload gigante derrubar o server)
const BODY_LIMIT = {
  'PUT /api/me': 1200 * 1024,                  // foto reduzida (~250 KB) com folga
  'POST /api/messages': 8 * 1024,
  'POST /api/report': 4 * 1024,
  'POST /api/admin/action': 4 * 1024,
  'POST /api/adwatch': 2 * 1024,
  'POST /api/redeem': 2 * 1024,
  default: 64 * 1024
};

// teto de armazenamento: se o banco passar disso, novas fotos são recusadas
// (o resto do app continua funcionando normalmente)
const DB_MAX_BYTES = 20 * 1024 * 1024;
function dbSizeGuess() {
  return Buffer.byteLength(JSON.stringify(db), 'utf8');
}

let inflight = 0;
const INFLIGHT_MAX = 120;

/* ---------------- validação ---------------- */
function validUserPayload(b, { isReg } = {}) {
  const out = {};
  if (isReg) {
    const username = String(b.username || '').trim().toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(username)) throw new Error('Usuário: 3–20 caracteres (letras, números, _).');
    if (userByName(username)) throw new Error('Esse usuário já está em uso.');
    out.username = username;
    out.email = validEmail(b.email);
    if (Object.values(db.users).some(u => u.email === out.email)) throw new Error('Este e-mail já está cadastrado.');
    const pw = String(b.password || '');
    if (pw.length < 8) throw new Error('Senha precisa de pelo menos 8 caracteres.');
    out.salt = crypto.randomBytes(16).toString('hex');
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
    else if (typeof b.photo !== 'string') throw new Error('Foto inválida.');
    else {
      // aceita só data-URL de imagem de verdade (impede HTML/SVG com script
      // e impede URL externa usada pra rastrear quem vê o perfil)
      const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(b.photo);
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

function validEmail(value) {
  const email = String(value || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Digite um e-mail válido.');
  return email;
}
// Recovery codes stay on the server, expire in 15 minutes, and are one-use.
const recovery = new Map();
async function sendRecoveryEmail(email, code) {
  const key = process.env.PM_BREVO_KEY, from = process.env.PM_MAIL_FROM;
  if (!key || !from) throw new Error('Recuperação por e-mail ainda não configurada.');
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST', headers: { 'api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ sender: { name: 'PatriotMatch', email: from }, to: [{ email }],
      subject: 'Seu código de recuperação PatriotMatch',
      textContent: 'Seu código é: ' + code + '. Ele vale por 15 minutos. Se não foi você, ignore este e-mail.' })
  });
  if (!response.ok) throw new Error('Não foi possível enviar o e-mail agora. Tente mais tarde.');
}

/* ---------------- rotas da API ---------------- */
const routes = {};

routes['POST /api/register'] = (req, res, body) => {
  const p = validUserPayload(body, { isReg: true });
  const need = ['name', 'age', 'gender', 'seeking', 'ideology'];
  for (const k of need) if (p[k] === undefined) throw new Error('Preencha todos os campos obrigatórios.');
  const id = newId('u');
  const user = {
    id,
    username: p.username, email: p.email, salt: p.salt, hash: p.hash,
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
  // a PRIMEIRA conta criada no servidor vira administradora (bootstrap).
  // depois disso, só quem estiver em PM_ADMIN ou marcado como admin entra.
  const temAdmin = Object.values(db.users).some(u => u && (u.admin === true || isAdmin(u)));
  if (!temAdmin && process.env.NODE_ENV !== 'production') user.admin = true;
  db.users[id] = user;
  const token = createSession(user);
  return { token, user: pubUser(user, user), me: pubUser(user, user) };
};

routes['POST /api/email'] = (req, res, body, ctx) => {
  const u = ctx.user;
  if (u.guest || !u.hash || !checkPass(String(body.password || ''), u.salt, u.hash)) throw new Error('Senha incorreta.');
  const email = validEmail(body.email);
  if (Object.values(db.users).some(v => v.id !== u.id && v.email === email)) throw new Error('Este e-mail já está cadastrado.');
  u.email = email; recovery.delete(u.id); save();
  return { ok: true };
};
routes['POST /api/recovery/request'] = async (req, res, body) => {
  if (!process.env.PM_BREVO_KEY || !process.env.PM_MAIL_FROM) throw new Error('Recuperação por e-mail ainda não configurada.');
  const email = validEmail(body.email);
  const user = Object.values(db.users).find(u => u.email === email && !u.guest && !u.banned);
  const generic = { ok: true, message: 'Se existir uma conta com esse e-mail, enviaremos um código.' };
  if (!user) return generic;
  if (!rateLimit('recovery-email|' + crypto.createHash('sha256').update(email).digest('hex'), 3, 60 * 60 * 1000)) return generic;
  const code = String(crypto.randomInt(0, 100000000)).padStart(8, '0');
  const secret = crypto.randomBytes(32).toString('hex');
  recovery.set(user.id, { digest: crypto.createHmac('sha256', secret).update(code).digest('hex'), secret, expires: now() + 15 * 60 * 1000, attempts: 0 });
  try { await sendRecoveryEmail(email, code); } catch (e) { recovery.delete(user.id); console.error('Erro no envio do e-mail:', e.message); }
  return generic;
};
routes['POST /api/recovery/reset'] = (req, res, body) => {
  const email = validEmail(body.email);
  const user = Object.values(db.users).find(u => u.email === email && !u.guest && !u.banned);
  const item = user && recovery.get(user.id);
  const fail = () => { throw new Error('Código inválido ou expirado.'); };
  if (!item || item.expires < now() || item.attempts >= 5) { if (user) recovery.delete(user.id); return fail(); }
  item.attempts++;
  const digest = crypto.createHmac('sha256', item.secret).update(String(body.code || '')).digest();
  const expected = Buffer.from(item.digest, 'hex');
  if (!crypto.timingSafeEqual(digest, expected)) { if (item.attempts >= 5) recovery.delete(user.id); return fail(); }
  const password = String(body.password || '');
  if (password.length < 8) throw new Error('Use uma senha com pelo menos 8 caracteres.');
  user.salt = crypto.randomBytes(16).toString('hex'); user.hash = hashPass(password, user.salt);
  recovery.delete(user.id);
  for (const tk in db.sessions) if (db.sessions[tk].userId === user.id) delete db.sessions[tk];
  save(); return { ok: true };
};

routes['POST /api/login'] = (req, res, body) => {
  const username = String(body.username || '').trim().toLowerCase();
  const pw = String(body.password || '');
  const user = userByName(username);
  if (!user || !user.hash || !checkPass(pw, user.salt, user.hash)) throw new Error('Usuário ou senha incorretos.');
  if (user.banned) throw new Error('Conta suspensa por violar as regras do app.');
  const token = createSession(user);
  return { token, user: pubUser(user, user) };
};

routes['POST /api/guest'] = (req, res) => {
  const id = newId('u');
  const n = Math.floor(1000 + Math.random() * 9000);
  const genders = ['m', 'f'];
  const user = {
    id, username: 'guest_' + n + '_' + crypto.randomBytes(2).toString('hex'),
    salt: '', hash: '',
    name: 'Visitante ' + n,
    age: 22 + Math.floor(Math.random() * 15),
    gender: genders[Math.floor(Math.random() * 2)],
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

routes['POST /api/logout'] = (req, res, body, ctx) => {
  if (ctx) delete db.sessions[ctx.token];
  save();
  return { ok: true };
};

routes['GET /api/me'] = (req, res, body, ctx) => {
  const u = ctx.user;
  return { user: pubUser(u, u), me: meView(u), likes: likeState(u) };
};

routes['PUT /api/me'] = (req, res, body, ctx) => {
  const u = ctx.user;
  const p = validUserPayload(body);
  const beforeAge = u.age, beforeGender = u.gender, beforeSeek = u.seeking;
  Object.assign(u, p);
  if (p.lat != null) u.hasLoc = true;
  u.lastActive = now();
  save();
  // se mudou idade/gênero/interesse, recarrega o feed no cliente (feito no client)
  void beforeAge; void beforeGender; void beforeSeek;
  return { user: pubUser(u, u), me: meView(u), likes: likeState(u) };
};

/* visão completa = só para o próprio dono (nunca vai pro feed) */
function meView(u) {
  return Object.assign(pubUser(u, u), {
    username: u.username, email: u.email || '', lat: u.lat, lng: u.lng, hasLoc: !!u.hasLoc,
    seeking: u.seeking, gender: u.gender, guest: !!u.guest,
    admin: isAdmin(u), premium: isPremium(u), premiumUntil: u.premiumUntil || 0,
    premiumDaysLeft: premiumDaysLeft(u)
  });
}

/* ---------------- curtidas: limite diário + recompensa por anúncio ---------------- */
function likeState(u) {
  const today = dayKey();
  if (u.likeDay !== today) { u.likeDay = today; u.likesUsed = 0; u.bonusLikes = 0; u.adsWatched = 0; }
  const bonus = u.bonusLikes || 0;
  const used = u.likesUsed || 0;
  const prem = isPremium(u);
  return {
    limit: LIKE_LIMIT, used, bonus,
    remaining: prem ? -1 : Math.max(0, LIKE_LIMIT + bonus - used), // -1 = ilimitado
    premium: prem, boost: prem, premiumDaysLeft: premiumDaysLeft(u),
    adReward: AD_REWARD, adMax: AD_REWARD_MAX, adsWatched: u.adsWatched || 0,
    canWatchAd: !prem && (u.adsWatched || 0) * AD_REWARD < AD_REWARD_MAX
  };
}

function consumeLike(u) {
  const st = likeState(u);
  if (st.premium) { u.likesUsed = (u.likesUsed || 0) + 1; return st; } // ilimitado
  if (st.remaining <= 0) {
    const e = new Error('Seus ' + LIKE_LIMIT + ' likes de hoje acabaram. Assista um anúncio pra ganhar +' + AD_REWARD + ' ou volte amanhã.');
    e.code = 'LIKE_LIMIT';
    throw e;
  }
  u.likesUsed = (u.likesUsed || 0) + 1;
  return likeState(u);
}

routes['GET /api/limits'] = (req, res, body, ctx) => ({ likes: likeState(ctx.user) });

/* recompensa por anúncio — o app avisa o servidor que o anúncio foi assistido.
   (quem quiser burlar consegue: é assim em qualquer app que paga por anúncio;
   o teto diário segura o abuso.) */
routes['POST /api/adwatch'] = (req, res, body, ctx) => {
  const u = ctx.user;
  const today = dayKey();
  if (u.likeDay !== today) { u.likeDay = today; u.likesUsed = 0; u.bonusLikes = 0; u.adsWatched = 0; }
  u.adsWatched = u.adsWatched || 0;
  if (u.adsWatched * AD_REWARD >= AD_REWARD_MAX) {
    throw new Error('Você já ganhou o máximo de bônus por hoje (' + AD_REWARD_MAX + ' likes extras).');
  }
  u.adsWatched += 1;
  u.bonusLikes = (u.bonusLikes || 0) + AD_REWARD;
  u.lastActive = now();
  save();
  return { ok: true, gained: AD_REWARD, likes: likeState(u) };
};

/* ---------------- Premium ---------------- */
routes['GET /api/premium'] = (req, res, body, ctx) => ({
  premium: isPremium(ctx.user),
  daysLeft: premiumDaysLeft(ctx.user),
  price: PREMIUM_PRICE,
  pix: PIX_KEY,
  benefits: [
    'Likes ILIMITADOS (sem os 37 por dia)',
    'BOOST: seu perfil aparece primeiro no feed da sua região',
    'Selo Premium no seu perfil',
    'Veja quem já te curtiu mesmo sem curtir de volta',
    'Filtro por ideologia liberado'
  ]
});

/* resgate de código de ativação (é assim que você entrega o Premium
   sem gateway de pagamento: gera o código no painel e manda pro cliente) */
routes['POST /api/redeem'] = (req, res, body, ctx) => {
  const u = ctx.user;
  const code = String(body.code || '').trim().toUpperCase();
  if (!code) throw new Error('Digite o código de ativação.');
  db.codes = db.codes || [];
  const c = db.codes.find(x => x.code === code);
  if (!c) throw new Error('Código inválido.');
  if (c.usedBy) throw new Error('Este código já foi usado.');
  if (c.expiresAt && c.expiresAt < now()) throw new Error('Código expirado.');
  c.usedBy = u.id; c.usedAt = now();
  const days = Number(c.days) || PREMIUM_DAYS;
  u.premiumUntil = Math.max(u.premiumUntil || 0, now()) + days * DAY_MS;
  u.lastActive = now();
  save();
  return { ok: true, days, premiumUntil: u.premiumUntil, daysLeft: premiumDaysLeft(u), likes: likeState(u) };
};

/* ---------------- denúncia / report ---------------- */
const REPORT_REASONS = ['perfil_falso', 'foto_ruim', 'assedio', 'golpe', 'menor', 'discurso_odio', 'outro'];
routes['POST /api/report'] = (req, res, body, ctx) => {
  const me = ctx.user;
  const target = userById(body.targetId);
  if (!target || target.id === me.id) throw new Error('Perfil inválido.');
  const reason = String(body.reason || '');
  if (!REPORT_REASONS.includes(reason)) throw new Error('Motivo inválido.');
  const dup = db.reports.find(r => r.by === me.id && r.targetId === target.id && now() - r.ts < 12 * 3600 * 1000);
  if (dup) throw new Error('Você já denunciou este perfil. Nossa equipe vai analisar.');
  db.reports.push({
    id: newId('r'), by: me.id, targetId: target.id, targetName: target.name,
    reason, note: String(body.note || '').trim().slice(0, 300), ts: now(), status: 'aberta'
  });
  save();
  return { ok: true, message: 'Denúncia enviada. Obrigado por ajudar a manter o app seguro.' };
};

/* ---------------- excluir a própria conta ---------------- */
function deleteAccount(u, why) {
  db.users[u.id] = null;
  delete db.users[u.id];
  db.swipes = (db.swipes || []).filter(x => x.from !== u.id && x.to !== u.id);
  const mine = new Set((db.matches || []).filter(m => m.a === u.id || m.b === u.id).map(m => m.id));
  db.matches = (db.matches || []).filter(m => !mine.has(m.id));
  db.messages = (db.messages || []).filter(x => !mine.has(x.matchId));
  db.reports = (db.reports || []).filter(r => r.by !== u.id && r.targetId !== u.id);
  (db.codes || []).forEach(c => { if (c.usedBy === u.id) { c.usedBy = null; c.usedAt = null; } });
  for (const tk in db.sessions) if (db.sessions[tk].userId === u.id) delete db.sessions[tk];
  const adm = db.admins || {};
  if (adm[u.id]) { delete adm[u.id]; }
  if (u.email) {
    db.deletedEmails = db.deletedEmails || [];
    db.deletedEmails.push({ h: crypto.createHash('sha256').update(String(u.email).toLowerCase()).digest('hex'), ts: now(), why: String(why || '') });
  }
  save();
}

routes['POST /api/deleteAccount'] = (req, res, body, ctx) => {
  const u = ctx.user;
  if (body.confirm !== true) throw new Error('Confirmação necessária.');
  if (!u.guest) {
    const pw = String(body.password || '');
    if (!pw) throw new Error('Digite sua senha pra confirmar a exclusão.');
    if (!u.hash || !checkPass(pw, u.salt, u.hash)) throw new Error('Senha incorreta.');
  }
  deleteAccount(u, body.reason);
  return { ok: true };
};

/* ---------------- painel de administração ---------------- */
function requireAdmin(ctx) {
  if (!ctx || !isAdmin(ctx.user)) {
    const e = new Error('Acesso restrito ao administrador.');
    e.code = 'FORBIDDEN';
    throw e;
  }
  return ctx.user;
}

routes['GET /api/admin'] = (req, res, body, ctx) => {
  requireAdmin(ctx);
  const users = Object.values(db.users).filter(u => u);
  const t = now();
  const reports = (db.reports || []).slice().sort((a, b) => b.ts - a.ts).slice(0, 200).map(r => ({
    id: r.id, ts: r.ts, reason: r.reason, note: r.note, status: r.status,
    by: (userById(r.by) || {}).name || '(conta excluída)',
    targetId: r.targetId, targetName: r.targetName,
    targetStillExists: !!userById(r.targetId)
  }));
  return {
    stats: {
      users: users.length,
      reais: users.filter(u => !u.guest).length,
      visitantes: users.filter(u => u.guest).length,
      online: users.filter(u => t - (u.lastActive || 0) < 5 * 60 * 1000).length,
      matches: (db.matches || []).length,
      mensagens: (db.messages || []).length,
      curtidasHoje: users.reduce((n, u) => n + (u.likeDay === dayKey() ? (u.likesUsed || 0) : 0), 0),
      anunciosHoje: users.reduce((n, u) => n + (u.likeDay === dayKey() ? (u.adsWatched || 0) : 0), 0),
      premium: users.filter(u => isPremium(u)).length,
      denunciasAbertas: (db.reports || []).filter(r => r.status === 'aberta').length,
      contasExcluidas: (db.deletedEmails || []).length
    },
    reports,
    codes: (db.codes || []).slice(-30).reverse().map(c => ({
      code: c.code, days: c.days, used: !!c.usedBy, ts: c.ts,
      usedBy: c.usedBy ? ((userById(c.usedBy) || {}).name || '(excluído)') : null
    })),
    users: users.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 100).map(u => ({
      id: u.id, name: u.name, username: u.username, age: u.age, gender: u.gender,
      ideology: u.ideology || 'outro', city: u.city, guest: !!u.guest,
      banned: !!u.banned, verified: !!u.verified, premium: isPremium(u), premiumDaysLeft: premiumDaysLeft(u),
      online: t - (u.lastActive || 0) < 5 * 60 * 1000,
      createdAt: u.createdAt, reports: (db.reports || []).filter(r => r.targetId === u.id).length,
      likesHoje: u.likeDay === dayKey() ? (u.likesUsed || 0) : 0
    }))
  };
};

routes['POST /api/admin/action'] = (req, res, body, ctx) => {
  const admin = requireAdmin(ctx);
  // gerar código NÃO precisa de usuário alvo — trata antes
  if (String(body.action) === 'gen_code') {
    db.codes = db.codes || [];
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 10; i++) code += alphabet[crypto.randomInt(alphabet.length)];
    const days = Number(body.days) || PREMIUM_DAYS;
    db.codes.push({ code, days, createdBy: admin.id, ts: now(), expiresAt: now() + 180 * DAY_MS });
    save();
    return { ok: true, code, days };
  }
  const target = userById(body.targetId);
  if (!target) throw new Error('Usuário não encontrado.');
  if (target.id === admin.id && body.action !== 'verify') throw new Error('Você não pode aplicar isso em si mesmo.');
  const action = String(body.action || '');
  if (action === 'ban') { target.banned = true; target.banReason = String(body.note || '').slice(0, 200); }
  else if (action === 'unban') { target.banned = false; delete target.banReason; }
  else if (action === 'verify') { target.verified = !target.verified; }
  else if (action === 'premium') {
    const days = Number(body.days) || PREMIUM_DAYS;
    target.premiumUntil = Math.max(target.premiumUntil || 0, now()) + days * DAY_MS;
    if (days >= 3650) target.premium = true;
  }
  else if (action === 'unpremium') { target.premium = false; target.premiumUntil = 0; }
  else if (action === 'delete') { deleteAccount(target, 'removida pela moderação'); }
  else if (action === 'report_done' || action === 'report_dismiss') {
    const r = (db.reports || []).find(x => x.id === body.reportId);
    if (!r) throw new Error('Denúncia não encontrada.');
    r.status = action === 'report_done' ? 'resolvida' : 'descartada';
    r.resolvedBy = admin.id; r.resolvedAt = now();
  } else throw new Error('Ação inválida.');
  save();
  return { ok: true };
};

routes['GET /api/feed'] = (req, res, body, ctx, q) => {
  const me = ctx.user;
  const minAge = Math.max(18, Number(q.minAge) || 18);
  const maxAge = Math.min(99, Number(q.maxAge) || 99);
  const maxKm = Number(q.km) > 0 ? Number(q.km) : Infinity;
  const gender = ['m', 'f'].includes(q.gender) ? q.gender : null;
  const ideo = ['liberal', 'neocon', 'paleocon', 'libertario', 'outro'].includes(q.ideologia)
    ? q.ideologia : null;

  const mySwipes = new Set(db.swipes.filter(s => s.from === me.id).map(s => s.to));

  let list = Object.values(db.users).filter(u => {
    if (u.id === me.id) return false;
    if (u.guest) return false;          // visitantes não aparecem pros outros
    if (mySwipes.has(u.id)) return false; // já curtiu/passou
    if (u.age < minAge || u.age > maxAge) return false;
    if (gender && u.gender !== gender) return false;
    if (ideo && (u.ideology || 'outro') !== ideo) return false;
    if (!seekOk(me, u)) return false;
    return true;
  });

  list = list.map(u => pubUser(u, me));
  list = list.filter(u => u.distanceKm === null || u.distanceKm <= maxKm);
  list.sort((a, b) => (a.distanceKm ?? 9999) - (b.distanceKm ?? 9999));
  return { users: list.slice(0, 60) };
};

routes['POST /api/swipe'] = (req, res, body, ctx) => {
  const me = ctx.user;
  const target = userById(body.targetId);
  const action = body.action;
  if (!target || target.id === me.id) throw new Error('Perfil inválido.');
  if (!['like', 'pass', 'super'].includes(action)) throw new Error('Ação inválida.');
  if (target.guest) throw new Error('Perfil inválido.');

  if (me.banned) throw new Error('Sua conta está suspensa por violar as regras.');

  const existing = db.swipes.find(s => s.from === me.id && s.to === target.id);
  // 'pass' (não curtir) é sempre livre; like/super contam no limite diário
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

function matchInfo(m, me) {
  const otherId = m.a === me.id ? m.b : m.a;
  const other = userById(otherId);
  const msgs = db.messages.filter(x => x.matchId === m.id);
  const last = msgs[msgs.length - 1];
  const unread = msgs.filter(x => x.from !== me.id && x.ts > (m.read[me.id] || 0)).length;
  return {
    id: m.id, ts: m.ts,
    user: pubUser(other, me),
    last: last ? last.text : '',
    lastTs: last ? last.ts : m.ts,
    unread
  };
}

routes['GET /api/likes'] = (req, res, body, ctx) => {
  const me = ctx.user;
  const likedMe = db.swipes
    .filter(s => s.to === me.id && s.action !== 'pass')
    .sort((a, b) => b.ts - a.ts);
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

routes['GET /api/matches'] = (req, res, body, ctx) => {
  const me = ctx.user;
  const list = db.matches
    .filter(m => m.a === me.id || m.b === me.id)
    .map(m => matchInfo(m, me))
    .sort((a, b) => b.lastTs - a.lastTs);
  return { matches: list };
};

routes['GET /api/messages'] = (req, res, body, ctx, q) => {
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

routes['POST /api/messages'] = (req, res, body, ctx) => {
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

routes['GET /api/updates'] = (req, res, body, ctx) => {
  const me = ctx.user;
  const likes = db.swipes.filter(s => s.to === me.id && s.action !== 'pass').length;
  const myMatches = db.matches.filter(m => m.a === me.id || m.b === me.id);
  let unread = 0;
  for (const m of myMatches) {
    unread += db.messages.filter(x => x.matchId === m.id && x.from !== me.id && x.ts > (m.read[me.id] || 0)).length;
  }
  return { likes, matches: myMatches.length, unread };
};

routes['GET /api/ping'] = () => ({ ok: true, ts: now() });
routes['GET /api/version'] = () => ({ version: VERSION });

/* ---------------- servidor ---------------- */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function sendJSON(res, code, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(b)
  });
  res.end(b);
}

function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('Payload muito grande.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('JSON inválido.')); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  let rel;
  try { rel = decodeURIComponent(urlPath.split('?')[0]); }
  catch (e) { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('400 — pedido inválido'); return; }
  if (rel === '/') rel = '/index.html';
  if (rel.indexOf('\0') >= 0) { res.writeHead(400); res.end(); return; }
  const file = path.normalize(path.join(PUB, rel));
  // precisa estar DENTRO da pasta public (com separador, pra não pegar publicX)
  if (file !== PUB && !file.startsWith(PUB + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403 — proibido');
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 — não encontrado');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      // no-cache em tudo: atualização automática no próximo load
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  // teto de requisições simultâneas: se encher, responde 503 em vez de cair
  if (inflight >= INFLIGHT_MAX) {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Retry-After': '2' });
    res.end(JSON.stringify({ error: 'Servidor cheio agora — tente de novo em alguns segundos.' }));
    return;
  }
  inflight++;

  // cabeçalhos de segurança contra vazamento de dados no navegador
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=()');
  res.setHeader('X-XSS-Protection', '0');

  const u = new URL(req.url, 'http://localhost');
  const pathname = u.pathname;
  const ip = String(req.socket.remoteAddress || 'x');
  const key = req.method + ' ' + pathname;

  // CORS restrito ao app/site (o WebView do APK manda Origin null ou file://)
  const origin = String(req.headers.origin || '');
  const okOrigin = !origin || origin === 'null' || origin === 'file://' ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ||
    /\.trycloudflare\.com$/.test(origin.replace(/^https?:\/\//, '')) ||
    origin === 'http://localhost:' + PORT;
  if (okOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); inflight--; return; }

  let release = null;
  let backup = null;
  try {
    if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);
    const previous = releaseQueue;
    releaseQueue = new Promise(resolve => { release = resolve; });
    await previous;
    backup = JSON.stringify(db);

    const handler = routes[key];
    if (!handler) return sendJSON(res, 404, { error: 'Rota não encontrada.' });

    // ---- rate limit (por IP nas rotas públicas, por sessão nas demais) ----
    let ctx = null;
    const isPublic = ['POST /api/register', 'POST /api/login', 'POST /api/guest',
      'GET /api/ping', 'GET /api/version', 'POST /api/recovery/request', 'POST /api/recovery/reset'].includes(key);
    if (!isPublic) {
      ctx = auth(req);
      if (!ctx) return sendJSON(res, 401, { error: 'Sessão expirada. Entre novamente.' });
      if (ctx.user.banned) {
        return sendJSON(res, 403, { error: 'Sua conta foi suspensa. Fale com o suporte: ' + (process.env.PM_SUPPORT || 'suporte@patriotmatch.app') });
      }
    }
    const DEVICE = {
      'POST /api/register': [8, 24 * 3600 * 1000],   // 8 contas por aparelho/dia
      'POST /api/guest': [12, 24 * 3600 * 1000]
    };
    const dv = DEVICE[key];
    if (dv && !rateLimit('dev|' + key + '|' + ip, dv[0], dv[1])) {
      res.setHeader('Retry-After', '3600');
      return sendJSON(res, 429, { error: 'Este aparelho já criou contas demais hoje. Use o login com a conta que você já tem.' });
    }
    const rl = RATE[key];
    if (rl) {
      // nas rotas públicas o limite é por IP; nas privadas, por sessão
      const who = ctx ? 'u:' + ctx.user.id : 'ip:' + ip;
      if (!rateLimit(key + '|' + who, rl[0], rl[1])) {
        res.setHeader('Retry-After', String(Math.ceil(rl[1] / 1000)));
        return sendJSON(res, 429, { error: 'Muitas ações em pouco tempo. Respire e tente de novo em instantes.' });
      }
    }
    // teto global por IP (qualquer rota) — segura script abusando do app
    if (!rateLimit('all|ip:' + ip, 900, 60 * 1000)) {
      return sendJSON(res, 429, { error: 'Muitas requisições deste aparelho. Tente em instantes.' });
    }

    // ---- corpo com limite próprio por rota ----
    let body = {};
    if (req.method === 'POST' || req.method === 'PUT') {
      const limit = BODY_LIMIT[key] || BODY_LIMIT.default;
      const declared = Number(req.headers['content-length'] || 0);
      if (declared && declared > limit) {
        req.destroy();
        return sendJSON(res, 413, { error: 'Envio muito grande. A foto precisa ser menor.' });
      }
      try { body = await readBody(req, limit); }
      catch (e) { return sendJSON(res, 413, { error: 'Envio muito grande. A foto precisa ser menor.' }); }
    }

    // ---- teto de armazenamento: banco cheio não aceita foto nova ----
    if (key === 'PUT /api/me' && body.photo && dbSizeGuess() > DB_MAX_BYTES) {
      return sendJSON(res, 507, { error: 'Armazenamento do servidor cheio. Tente novamente mais tarde.' });
    }

    const q = Object.fromEntries(u.searchParams.entries());
    const out = await handler(req, res, body, ctx, q);
    if (JSON.stringify(db) !== backup) {
      try { await persistDatabase(); } catch (e) { console.error('Falha ao persistir:', e.message); throw new Error('Não foi possível salvar os dados. Tente mais tarde.'); }
    }
    sendJSON(res, 200, out);
  } catch (e) {
    if (backup) db = shape(JSON.parse(backup));
    const code = e.code === 'FORBIDDEN' ? 403 : e.code === 'LIKE_LIMIT' ? 429 : 400;
    sendJSON(res, code, { error: e.message || 'Erro inesperado.', code: e.code || undefined });
  } finally {
    if (release) release();
    inflight--;
  }
});

// rede de segurança: erro inesperado num handler não pode derrubar o servidor
process.on('uncaughtException', e => console.error('Erro inesperado (servidor segue no ar):', e.message));
process.on('unhandledRejection', e => console.error('Promise rejeitada (servidor segue no ar):', e && e.message));

/* abre o navegador padrão (duplo clique no .exe = já abre o app) */
function openBrowser(url) {
  if (process.env.PM_NO_OPEN) return;
  try {
    const { spawn } = require('child_process');
    let child;
    if (process.platform === 'win32') child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
    else if (process.platform === 'darwin') child = spawn('open', [url], { detached: true, stdio: 'ignore' });
    else child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch (e) { /* segue o baile sem abrir */ }
}

/* porta: usa 8080; se ocupada, tenta a próxima */
function listen(port, tries) {
  server.once('error', err => {
    if (err.code === 'EADDRINUSE' && tries < 20) listen(port + 1, tries + 1);
    else { console.error('Erro ao iniciar:', err.message); process.exit(1); }
  });
  server.listen(port, '0.0.0.0', () => {
    const url = 'http://localhost:' + port;
    console.log('\n  ❤️  PatriotMatch no ar em ' + url);
    if (isPkg) console.log('  📁 Seus dados ficam em: ' + DATA + '\n');
    openBrowser(url);
  });
}
setupDatabase().then(() => listen(PORT, 0)).catch(e => { console.error('Servidor não iniciado:', e.message); process.exit(1); });
