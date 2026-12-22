'use strict';

/* ================= PatriotMatch — cliente ================= */
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));

const APP_VERSION = 9; // bumpa junto com VERSION no server.js (auto-update)
const IDEO_LABELS = { liberal: 'Liberal', neocon: 'Neocon', paleocon: 'Paleocon',
  libertario: 'Libertário', outro: 'Outro' };

const S = {
  token: localStorage.getItem('pm_token') || null,
  me: null,
  feed: [],
  likes: [],
  matches: [],
  f: { minAge: 18, maxAge: 60, km: 50, gender: 'any', ideo: 'todos' },
  view: 'deck',
  chat: null,
  chatTimer: null,
  pollTimer: null,
  counts: { likes: 0, matches: 0, unread: 0 },
  pendingMatch: null,
  likesState: null,
  reportTarget: null,
  adTimer: null,
  admin: null,
  lsTarget: null,
  remoteDownUntil: 0,
  downToasted: false,
  updating: false
};

const ALL_TAGS = ['Churrasco','Praia','Fé','Família','Política','Economia','Liberdade','Academia',
  'Viagens','Games','Tecnologia','Culinária','Música','Futebol','Leitura','Natureza',
  'Militar','Empreendedorismo','Pets','Café',
  'Bolsonaro 22','Flávio 22','Mito','Pátria e Família'];

/* ---------------- API ---------------- */
// servidor efetivo: override do usuário (perfil) ou o padrão do build (nuvem)
function effectiveRemote() {
  const stored = String(localStorage.getItem('pm_server') || '').trim().replace(/\/+$/, '');
  if (window.PM_EMBEDDED) return String(window.PM_DEFAULT_SERVER || '').trim().replace(/\/+$/, '');
  if (stored) return stored;
  return String(window.PM_DEFAULT_SERVER || '').trim().replace(/\/+$/, '');
}

/* Endereço fixo (definido no .exe/APK). Se ele estiver fora do ar, o app
   pode perguntar a uma lista de espelhos qual é o endereço atual — assim
   ele nunca fica preso a um servidor morto. */
function mirrorList() {
  const raw = String(window.PM_MIRRORS || '').split(',').map(x => x.trim()).filter(Boolean);
  const saved = String(localStorage.getItem('pm_mirrors') || '').split(',').map(x => x.trim()).filter(Boolean);
  return raw.concat(saved);
}

async function discoverServer() {
  // 1) ponteiro público (ntfy): devolve o endereço atual do servidor
  const topic = String(window.PM_TOPIC || '').trim();
  if (topic) {
    try {
      const r = await fetch('https://ntfy.sh/' + topic + '/json?poll=1&since=24h', { cache: 'no-store' });
      if (r.ok) {
        const txt = await r.text();
        let achado = '';
        txt.split('\n').forEach(linha => {
          if (!linha.trim()) return;
          try {
            const o = JSON.parse(linha);
            const m = String(o.message || '').match(/https?:\/\/[a-z0-9.-]+\.trycloudflare\.com/i);
            if (m) achado = m[0];
          } catch (e) {}
        });
        if (achado) {
          const ping = await fetch(achado.replace(/\/+$/, '') + '/api/version', { cache: 'no-store' });
          if (ping.ok) {
            localStorage.setItem('pm_server', achado.replace(/\/+$/, ''));
            S.remoteDownUntil = 0;
            return achado;
          }
        }
      }
    } catch (e) { /* segue pros espelhos */ }
  }

  // 2) lista de espelhos manual
  const alvos = mirrorList();
  if (!alvos.length) return null;
  for (const url of alvos) {
    try {
      const r = await fetch(url, { method: 'GET', cache: 'no-store' });
      if (!r.ok) continue;
      const txt = (await r.text()).trim();
      // aceita texto puro ou JSON {server:"..."}
      let cand = txt;
      if (txt.startsWith('{')) {
        try { cand = (JSON.parse(txt).server || '').trim(); } catch (e) { cand = ''; }
      }
      if (!/^https?:\/\/\S+$/.test(cand)) continue;
      const ping = await fetch(cand.replace(/\/+$/, '') + '/api/version', { cache: 'no-store' });
      if (!ping.ok) continue;
      localStorage.setItem('pm_server', cand.replace(/\/+$/, ''));
      S.remoteDownUntil = 0;
      return cand;
    } catch (e) { /* tenta o próximo espelho */ }
  }
  return null;
}

async function api(path, opts = {}) {
  const remote = effectiveRemote();
  const LB = window.LocalBackend;
  const canLocal = LB && LB.available && LB.available();
  const method = opts.method || 'GET';
  const fallow = !!remote; // remoto configurado:401 no fallback NÃO desloga
  const cooling = S.remoteDownUntil > Date.now();
  // GET e visitante são "descartáveis": podem cair pro local sem confundir contas
  const soft = method === 'GET' || path === '/guest';

  const localHandle = async () => {
    const r = await LB.handle(method, '/api' + path, opts.body, S.token);
    if (!r.ok) {
      if (r.status === 401) {
        if (fallow) throw new Error('Servidor indisponível — tentando de novo em instantes…');
        logoutLocal();
      }
      throw new Error((r.data && r.data.error) || ('Erro ' + r.status));
    }
    return r.data;
  };

  // modo local puro (APK sem servidor): tudo local
  if (!remote) throw new Error('Servidor online não configurado.');

  // servidor configurado mas fora do ar:
  //  - leituras caem pro local (o app continua navegável)
  //  - cadastro/login/perfil TAMBÉM caem pro local: o usuário não fica travado
  //    na porta de entrada por causa de servidor. Quando o servidor voltar,
  //    ele continua funcionando (conta local é só um "modo de emergência")
  if (remote && cooling) {
    if (!S.discovering && mirrorList().length) {
      S.discovering = true;
      Promise.resolve(null).then(novo => {
        S.discovering = false;
        if (novo && !S.reloaded) { S.reloaded = true; setTimeout(() => location.reload(), 600); }
      }).catch(() => { S.discovering = false; });
    }
    throw new Error('Sem conexão com o servidor — tente novamente em instantes.');
  }

  let res;
  try {
    res = await fetch(remote + '/api' + path, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(S.token ? { Authorization: 'Bearer ' + S.token } : {})
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
  } catch (e) {
    // rede caiu → resfriamento de 20s (evita martelar servidor morto)
    S.remoteDownUntil = Date.now() + 20000;
    // tenta achar um servidor novo (endereço muda quando o túnel reinicia)
    if (!S.discovering) {
      S.discovering = true;
      Promise.resolve(null).then(novo => {
        S.discovering = false;
        if (novo && !S.reloaded) {
          S.reloaded = true;
          toast('📡 Reconectando ao servidor…');
          setTimeout(() => location.reload(), 800);
        }
      }).catch(() => { S.discovering = false; });
    }
    throw new Error('Sem conexão com o servidor.');
  }
  S.remoteDownUntil = 0;
  S.downToasted = false;
  let data = {};
  try { data = await res.json(); } catch (e) {}
  if (!res.ok) {
    if (res.status === 401) { logoutLocal(); throw new Error(data.error || 'Sessão expirada.'); }
    throw new Error(data.error || ('Erro ' + res.status));
  }
  return data;
}

/* -------- auto-update: versão do servidor > versão do app → recarrega -------- */
async function checkVersion() {
  if (S.updating) return;
  try {
    const remote = effectiveRemote();
    const r = await fetch(remote + '/api/version', { cache: 'no-store' });
    if (!r.ok) return;
    const d = await r.json();
    if (!(d.version > APP_VERSION)) return;
    const key = 'pm_upd_' + d.version;
    if (sessionStorage.getItem(key)) return;
    sessionStorage.setItem(key, '1');
    S.updating = true;
    toast('🚀 Atualização encontrada — atualizando…');
    setTimeout(() => {
      if (window.PM_EMBEDDED && window.PM_DEFAULT_SERVER) {
        // saindo do app empacotado pro servidor (leva a sessão junto)
        const t = localStorage.getItem('pm_token');
        location.href = remote + '/' + (t ? '#t=' + encodeURIComponent(t) : '');
      } else {
        location.reload();
      }
    }, 1400);
  } catch (e) { /* offline: tenta de novo no próximo ciclo */ }
}

function logoutLocal() {
  S.token = null; S.me = null;
  localStorage.removeItem('pm_token');
  stopPolling();
  $('#main').hidden = true;
  $('#view-auth').hidden = false;
}

/* ---------------- util ---------------- */
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function hashN(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}
function initials(name) {
  return String(name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();
}
// só aceita data-URL de imagem raster — bloqueia SVG/HTML com script
// (o que era uma falha de XSS: a foto vinha do servidor e ia direto pro HTML)
function safePhoto(p) {
  return (typeof p === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(p)) ? p : null;
}
function avatarHTML(u, cls = '') {
  const ph = safePhoto(u && u.photo);
  if (ph) return `<img src="${ph}" alt="">`;
  const n = hashN(u.id || u.name || 'x') % 5;
  return `<div class="card-avatar av${n} ${cls}">${esc(initials(u.name))}</div>`;
}
function fmtKm(km) {
  if (km == null) return '';
  if (km < 1) return Math.round(km * 1000) + ' m';
  return String(km).replace('.', ',') + ' km';
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  t.classList.remove('hide');
  clearTimeout(t._h);
  t._h = setTimeout(() => {
    t.classList.add('hide');
    setTimeout(() => { t.hidden = true; }, 320);
  }, 2600);
}


/* ---------------- limite de likes + recompensa por anúncio ---------------- */
function renderQuota(st) {
  if (!st) return;
  S.likesState = st;
  const box = $('#likeQuota');
  if (!box) return;
  box.hidden = false;
  if (st.premium) {
    $('#likeQuotaTxt').innerHTML = `👑 <b>Premium</b> — likes ilimitados` +
      (st.premiumDaysLeft > 0 ? ` <small>(${st.premiumDaysLeft}d)</small>` : '');
  } else {
    $('#likeQuotaTxt').innerHTML = st.remaining > 0
      ? `💚 <b>${st.remaining}</b> likes restantes hoje`
      : `😅 Seus likes de hoje acabaram`;
  }
  const btn = $('#btnAdReward');
  btn.hidden = !st.canWatchAd;
  btn.textContent = `🎁 +${st.adReward} grátis`;
  const pb = $('#btnPremium');
  if (pb) { pb.hidden = !!st.premium; }
}

async function refreshQuota() {
  try { const r = await api('/limits'); renderQuota(r.likes); } catch (e) {}
}

$('#btnAdReward').onclick = () => openAd();
function openAd() {
  const st = S.likesState || { adReward: 10 };
  $('#adOverlay').hidden = false;
  const claim = $('#adClaim');
  const timer = $('#adTimer');
  claim.disabled = true;
  claim.textContent = 'Ganhar +' + (st.adReward || 10) + ' likes';
  let n = 5;
  timer.textContent = n;
  timer.hidden = false;
  clearInterval(S.adTimer);
  S.adTimer = setInterval(() => {
    n--;
    timer.textContent = n > 0 ? n : '✓';
    if (n <= 0) {
      clearInterval(S.adTimer);
      timer.hidden = true;
      claim.disabled = false;
      claim.textContent = 'Ganhar +' + (st.adReward || 10) + ' likes ✅';
    }
  }, 1000);
}
$('#adClose').onclick = () => { clearInterval(S.adTimer); $('#adOverlay').hidden = true; };
$('#adClaim').onclick = async () => {
  clearInterval(S.adTimer);
  try {
    const r = await api('/adwatch', { method: 'POST', body: {} });
    renderQuota(r.likes);
    $('#adOverlay').hidden = true;
    toast(`+${r.gained} likes liberados! 💚`);
  } catch (e) { toast(e.message); }
};


/* ---------------- premium ---------------- */
const BENEFITS_FALLBACK = [
  'Likes ILIMITADOS (sem os 37 por dia)',
  'BOOST: perfil aparece primeiro na sua região',
  'Selo Premium no perfil',
  'Veja quem já te curtiu',
  'Filtro por ideologia liberado'
];
$('#btnPremium').onclick = () => openPremium();
async function openPremium() {
  openSheet('#premiumSheet');
  try {
    const r = await api('/premium');
    $('#premPrice').textContent = r.price + ' / mês';
    $('#premBenefits').innerHTML = (r.benefits || BENEFITS_FALLBACK)
      .map(b => `<li>${esc(b)}</li>`).join('');
    $('#premStatus').textContent = r.premium
      ? (r.daysLeft > 0 ? `Você já é Premium — ${r.daysLeft} dias restantes ✅` : 'Você é Premium ✅')
      : 'Você ainda não é Premium.';
    if (r.pix) {
      $('#premPay').hidden = false;
      $('#pixKey').textContent = r.pix;
      $('#premContact').textContent = 'Dúvidas? Fale com o suporte do app.';
    } else {
      $('#premPay').hidden = true;
      $('#premContact').textContent = 'Pagamento por PIX: fale com o administrador do app pra receber a chave.';
    }
  } catch (e) { toast(e.message); }
}
$('#premClose').onclick = () => closeSheets();
$('#pixCopy').onclick = async () => {
  const k = $('#pixKey').textContent;
  try { await navigator.clipboard.writeText(k); toast('Chave PIX copiada 📋'); }
  catch (e) { toast('Chave: ' + k); }
};
$('#premRedeem').onclick = async () => {
  const code = $('#premCode').value.trim();
  if (!code) return toast('Digite o código');
  try {
    const r = await api('/redeem', { method: 'POST', body: { code } });
    if (r.likes) renderQuota(r.likes);
    $('#premStatus').textContent = `Premium ativado por ${r.days} dias! 👑`;
    $('#premCode').value = '';
    toast(`Premium ativado: ${r.days} dias 👑`);
    await bootQuiet();
  } catch (e) { toast(e.message); }
};
async function bootQuiet() {
  try {
    const r = await api('/me');
    S.me = r.me;
    if (r.likes) renderQuota(r.likes);
    const admBtn = $('#btnAdmin');
    if (admBtn) admBtn.hidden = !(S.me && S.me.admin);
  } catch (e) {}
}

/* ---------------- denúncia ---------------- */
function openReport(u) {
  if (!u) return;
  S.reportTarget = u;
  $('#reportWho').textContent = `Você está denunciando: ${u.name}`;
  $('#reportNote').value = '';
  $('#reportReason').value = 'perfil_falso';
  closeSheets();
  openSheet('#reportSheet');
}
$('#lsReport').onclick = () => openReport(S.lsTarget);
$('#reportCancel').onclick = () => { closeSheets(); S.reportTarget = null; };
$('#reportSend').onclick = async () => {
  const u = S.reportTarget;
  if (!u) return;
  try {
    const r = await api('/report', { method: 'POST', body: {
      targetId: u.id, reason: $('#reportReason').value, note: $('#reportNote').value
    }});
    closeSheets();
    S.reportTarget = null;
    toast(r.message || 'Denúncia enviada 🚩');
  } catch (e) { toast(e.message); }
};

/* ---------------- auth ---------------- */
function showApp() {
  $('#view-auth').hidden = true;
  $('#main').hidden = false;
  const pill = $('#onlinePill');
  if (pill) {
    pill.innerHTML = effectiveRemote()
      ? '<i></i> online — servidor nuvem'
      : '<i></i> online';
  }
}

$('#tabLogin').onclick = () => switchTab(true);
$('#tabReg').onclick = () => switchTab(false);
function switchTab(login) {
  $('#tabLogin').classList.toggle('on', login);
  $('#tabReg').classList.toggle('on', !login);
  $('#formLogin').hidden = !login;
  $('#formReg').hidden = login;
  $('#formRecovery').hidden = true;
  $('#lgErr').hidden = true;
  $('#rgErr').hidden = true;
}

$('#formLogin').onsubmit = async e => {
  e.preventDefault();
  const err = $('#lgErr');
  err.hidden = true;
  try {
    const r = await api('/login', { method: 'POST', body: {
      username: $('#lgUser').value, password: $('#lgPass').value
    }});
    S.token = r.token;
    localStorage.setItem('pm_token', r.token);
    await boot();
  } catch (ex) { err.textContent = ex.message; err.hidden = false; }
};

$('#formReg').onsubmit = async e => {
  e.preventDefault();
  const err = $('#rgErr');
  err.hidden = true;
  const age = Number($('#rgAge').value);
  if (!age || age < 18) { err.textContent = 'Você precisa ter 18+ para entrar.'; err.hidden = false; return; }
  try {
    const r = await api('/register', { method: 'POST', body: {
      username: $('#rgUser').value,
      email: $('#rgEmail').value,
      password: $('#rgPass').value,
      name: $('#rgName').value,
      age,
      gender: $('#rgGender').value,
      seeking: $('#rgSeek').value,
      ideology: $('#rgIdeo').value,
      city: $('#rgCity').value || 'Praia Grande'
    }});
    S.token = r.token;
    localStorage.setItem('pm_token', r.token);
    await boot();
    toast('Conta criada! Tem gente te esperando 👀');
  } catch (ex) { err.textContent = ex.message; err.hidden = false; }
};

$('#btnForgot').onclick = () => { $('#formLogin').hidden = true; $('#formRecovery').hidden = false; };
$('#btnCancelRecovery').onclick = () => switchTab(true);
$('#btnSendCode').onclick = async () => {
  const status = $('#recStatus'); status.textContent = 'Solicitando código…';
  try {
    const result = await api('/recovery/request', { method: 'POST', body: { email: $('#recEmail').value } });
    status.textContent = result.message;
  } catch (ex) { status.textContent = ex.message; }
};
$('#formRecovery').onsubmit = async e => {
  e.preventDefault(); const status = $('#recStatus');
  try {
    await api('/recovery/reset', { method: 'POST', body: { email: $('#recEmail').value, code: $('#recCode').value, password: $('#recPass').value } });
    $('#recPass').value = ''; status.textContent = 'Senha alterada. Volte e entre com a nova senha.';
  } catch (ex) { status.textContent = ex.message; }
};
$('#btnEmail').onclick = () => { $('#formEmail').hidden = !$('#formEmail').hidden; $('#profileEmail').value = (S.me && S.me.email) || ''; };
$('#formEmail').onsubmit = async e => {
  e.preventDefault(); const status = $('#emailStatus');
  try {
    await api('/email', { method: 'POST', body: { email: $('#profileEmail').value, password: $('#profilePassword').value } });
    if (S.me) S.me.email = $('#profileEmail').value;
    $('#profilePassword').value = ''; status.textContent = 'E-mail salvo. O envio de recuperação depende da configuração do serviço de e-mail.';
  } catch (ex) { status.textContent = ex.message; }
};

$('#btnGuest').onclick = async () => {
  try {
    const r = await api('/guest', { method: 'POST', body: {} });
    S.token = r.token;
    localStorage.setItem('pm_token', r.token);
    await boot();
  } catch (ex) { toast(ex.message); }
};

$('#btnLogout').onclick = async () => {
  try { await api('/logout', { method: 'POST', body: {} }); } catch (e) {}
  logoutLocal();
  toast('Você saiu. Até logo! 👋');
};

/* ---------------- boot ---------------- */
async function boot() {
  const r = await api('/me');
  S.me = r.me;
  if (r.likes) renderQuota(r.likes);
  const admBtn = $('#btnAdmin');
  if (admBtn) admBtn.hidden = !(S.me && S.me.admin);
  showApp();
  fillProfile();
  updateLocBanner();
  await Promise.all([loadFeed(), loadLikes(), loadMatches()]);
  startPolling();
  setView('deck');
}

/* ---------------- navegação ---------------- */
$$('.tabbar button').forEach(b => {
  b.onclick = () => setView(b.dataset.view);
});

function setView(v) {
  S.view = v;
  $$('.tabbar button').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  ['deck', 'likes', 'matches', 'profile'].forEach(name => {
    $('#view-' + name).hidden = name !== v;
  });
  if (v === 'likes') loadLikes();
  if (v === 'matches') { closeChat(); loadMatches(); }
  if (v === 'deck') loadFeed();
}

/* ---------------- filtros ---------------- */
$('#fKm').onchange = e => { S.f.km = Number(e.target.value); loadFeed(); };
$('#fIdeo').onchange = e => {
  S.f.ideo = e.target.value;
  loadFeed();
  toast(e.target.value === 'todos'
    ? '🧭 Mostrando todas as ideologias'
    : '🧭 Só perfis: ' + (IDEO_LABELS[e.target.value] || e.target.value));
};
$$('#fGender button').forEach(b => {
  b.onclick = () => {
    $$('#fGender button').forEach(x => x.classList.remove('on'));
    b.classList.add('on');
    S.f.gender = b.dataset.g;
    loadFeed();
  };
});

/* sheet de idade */
$('#chipAge').onclick = () => openSheet('#ageSheet');
$('#ageMin').oninput = syncAgeUI;
$('#ageMax').oninput = syncAgeUI;
function syncAgeUI() {
  let a = Number($('#ageMin').value), b = Number($('#ageMax').value);
  if (a > b - 1) { if (document.activeElement === $('#ageMin')) { a = b - 1; $('#ageMin').value = a; } else { b = a + 1; $('#ageMax').value = b; } }
  $('#ageMinVal').textContent = a;
  $('#ageMaxVal').textContent = b;
  const min = 18, max = 99;
  const p1 = (a - min) / (max - min) * 100;
  const p2 = (b - min) / (max - min) * 100;
  const fill = $('#rangeFill');
  fill.style.left = p1 + '%';
  fill.style.width = (p2 - p1) + '%';
}
$('#ageApply').onclick = () => {
  S.f.minAge = Number($('#ageMin').value);
  S.f.maxAge = Number($('#ageMax').value);
  $('#ageLabel').textContent = S.f.minAge + '–' + S.f.maxAge;
  closeSheets();
  loadFeed();
  toast(`Idade: ${S.f.minAge} a ${S.f.maxAge} anos`);
};

/* ---------------- feed / deck ---------------- */
async function loadFeed() {
  if (!S.me) return;
  try {
    const q = `minAge=${S.f.minAge}&maxAge=${S.f.maxAge}&km=${S.f.km}` +
      `&gender=${S.f.gender}&ideologia=${encodeURIComponent(S.f.ideo || 'todos')}`;
    const r = await api('/feed?' + q);
    S.feed = r.users;
    renderDeck();
  } catch (e) { /* silencioso */ }
}

function renderDeck() {
  const deck = $('#deck');
  if (!S.feed.length) {
    deck.innerHTML = `<div class="empty" style="position:absolute;inset:0;display:flex;flex-direction:column;justify-content:center">
      <div class="empty-emoji">🇧🇷</div>
      <p>Ninguém por perto com esses filtros…<br><small>Amplie a idade ou a distância!</small></p>
    </div>`;
    return;
  }
  const cards = S.feed.slice(0, 3);
  deck.innerHTML = cards.map((u, i) => cardHTML(u, i)).reverse().join('');
  const top = deck.querySelector('.card:not(.behind):not(.behind2)');
  if (top) attachDrag(top);
}

function cardHTML(u, i) {
  const depth = i === 0 ? '' : (i === 1 ? ' behind' : ' behind2');
  const dist = u.distanceKm != null
    ? `<span class="dist">📍 ${fmtKm(u.distanceKm)}</span>` : '';
  const ideo = IDEO_LABELS[u.ideology]
    ? `<span class="ideo-badge ib-${esc(u.ideology)}">${IDEO_LABELS[u.ideology]}</span>` : '';
  const tags = (u.interests || []).slice(0, 4).map((t, j) =>
    `<span class="tag${j % 2 ? ' alt' : ''}">${esc(t)}</span>`).join('');
  return `
  <article class="card${depth}" data-id="${u.id}">
    <div class="card-media">
      ${avatarHTML(u)}
      ${u.online ? '<div class="online-dot">online agora</div>' : ''}
      <div class="stamp like">CURTIR</div>
      <div class="stamp nope">PASSAR</div>
      <div class="stamp super">SUPER</div>
    </div>
    <div class="card-info">
      <div class="card-name">${esc(u.name)}, ${u.age} ${dist}</div>
      <div class="card-city">${esc(u.city || '')} ${ideo}</div>
      ${u.bio ? `<p class="card-bio">${esc(u.bio)}</p>` : ''}
      ${tags ? `<div class="tags">${tags}</div>` : ''}
    </div>
  </article>`;
}

/* arrastar o card de cima */
function attachDrag(card) {
  let startX = 0, startY = 0, dx = 0, dy = 0, dragging = false;
  const likeS = card.querySelector('.stamp.like');
  const nopeS = card.querySelector('.stamp.nope');
  const supS = card.querySelector('.stamp.super');

  card.addEventListener('pointerdown', e => {
    if (e.button !== undefined && e.button !== 0) return;
    dragging = true;
    startX = e.clientX; startY = e.clientY;
    card.style.transition = 'none';
    card.setPointerCapture(e.pointerId);
  });
  card.addEventListener('pointermove', e => {
    if (!dragging) return;
    dx = e.clientX - startX;
    dy = e.clientY - startY;
    const rot = dx * 0.05;
    card.style.transform = `translate(${dx}px, ${dy}px) rotate(${rot}deg)`;
    const p = Math.min(1, Math.abs(dx) / 110);
    likeS.style.opacity = dx > 0 ? p : 0;
    nopeS.style.opacity = dx < 0 ? p : 0;
    supS.style.opacity = dy < -60 && Math.abs(dx) < 60 ? Math.min(1, -dy / 90) : 0;
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    card.style.transition = 'transform .28s ease, opacity .28s ease';
    if (dy < -110 && Math.abs(dx) < 80) return flyOut('super');
    if (dx > 110) return flyOut('like');
    if (dx < -110) return flyOut('pass');
    card.style.transform = '';
    likeS.style.opacity = nopeS.style.opacity = supS.style.opacity = 0;
  };
  card.addEventListener('pointerup', end);
  card.addEventListener('pointercancel', end);
}

function flyOut(action) {
  const card = $('#deck .card:not(.behind):not(.behind2)');
  if (!card || card._busy) return;
  card._busy = true;
  const id = card.dataset.id;
  const target = S.feed.find(u => u.id === id);
  if (!target) return;

  const dir = action === 'pass' ? -1 : 1;
  card.style.transition = 'transform .32s ease-in, opacity .32s ease-in';
  if (action === 'super') card.style.transform = 'translateY(-140%) rotate(-8deg)';
  else card.style.transform = `translate(${dir * 140}%, ${dir * 20}px) rotate(${dir * 24}deg)`;
  card.style.opacity = '0';

  S.feed = S.feed.filter(u => u.id !== id);
  setTimeout(renderDeck, 240);

  api('/swipe', { method: 'POST', body: { targetId: id, action } })
    .then(r => {
      if (r.likes) renderQuota(r.likes);
      if (r.match) showMatch(r.match);
      if (action !== 'pass') loadLikes();
    })
    .catch(e => {
      // devolve o card pro baralho quando o servidor recusa (ex.: limite de likes)
      if (target) S.feed = [target].concat(S.feed);
      renderDeck();
      toast(e.message);
      if (/acabaram/i.test(e.message)) { refreshQuota(); setTimeout(openAd, 900); }
    });
}

$('#btnPass').onclick = () => flyOut('pass');
$('#btnLike').onclick = () => flyOut('like');
$('#btnSuper').onclick = () => flyOut('super');

/* ---------------- overlay match ---------------- */
function showMatch(m) {
  S.pendingMatch = m;
  $('#matchWith').innerHTML = `Você e <b>${esc(m.user.name)}</b> curtiram um ao outro`;
  $('#matchOverlay').hidden = false;
}
$('#mclose').onclick = () => { $('#matchOverlay').hidden = true; };
$('#mgoChat').onclick = () => {
  $('#matchOverlay').hidden = true;
  setView('matches');
  const m = S.matches.find(x => x.id === (S.pendingMatch && S.pendingMatch.id)) || S.pendingMatch;
  if (m) openChat(m);
};

/* ---------------- curtidas ---------------- */
async function loadLikes() {
  if (!S.me) return;
  try {
    const r = await api('/likes');
    S.likes = r.users;
    renderLikes();
  } catch (e) {}
}

function renderLikes() {
  const grid = $('#likesGrid');
  const list = S.likes;
  $('#likesTotal').textContent = list.length ? list.length : '';
  $('#likesEmpty').hidden = list.length > 0;
  grid.innerHTML = list.map(u => `
    <div class="tile${u.matched ? ' matched' : ''}" data-id="${u.id}">
      ${avatarHTML(u)}
      <div class="tile-heart">${u.matched ? '💚 match' : '❤️ curtiu'}</div>
      <div class="tile-meta">
        <span>${esc(u.name)}, ${u.age}</span>
        ${u.distanceKm != null ? `<span class="km">${fmtKm(u.distanceKm)}</span>` : ''}
      </div>
    </div>`).join('');
  grid.querySelectorAll('.tile').forEach(t => {
    t.onclick = () => openLikeSheet(t.dataset.id);
  });
}

function openLikeSheet(id) {
  const u = S.likes.find(x => x.id === id);
  if (!u) return;
  S.lsTarget = u;
  $('#lsAvatar').innerHTML = avatarHTML(u);
  $('#lsName').textContent = `${u.name}, ${u.age}`;
  $('#lsMeta').textContent =
    [u.city, u.distanceKm != null ? '📍 ' + fmtKm(u.distanceKm) : '', u.online ? '● online agora' : '']
      .filter(Boolean).join('  ·  ');
  $('#lsBio').textContent = u.bio || 'Sem descrição.';
  $('#lsTags').innerHTML = (u.interests || []).map((t, j) =>
    `<span class="tag${j % 2 ? ' alt' : ''}">${esc(t)}</span>`).join('');
  $('#lsLike').textContent = u.matched ? '💬 Abrir chat' : '💚 Curtir';
  openSheet('#likeSheet');
}

$('#lsPass').onclick = async () => {
  if (!S.lsTarget) return;
  try {
    await api('/swipe', { method: 'POST', body: { targetId: S.lsTarget.id, action: 'pass' } });
    closeSheets();
    S.likes = S.likes.filter(x => x.id !== S.lsTarget.id);
    renderLikes();
    loadFeed();
  } catch (e) { toast(e.message); }
};

$('#lsLike').onclick = async () => {
  if (!S.lsTarget) return;
  const u = S.lsTarget;
  if (u.matched) { closeSheets(); setView('matches'); const m = S.matches.find(x => x.user.id === u.id); if (m) openChat(m); return; }
  try {
    const r = await api('/swipe', { method: 'POST', body: { targetId: u.id, action: 'like' } });
    if (r.likes) renderQuota(r.likes);
    closeSheets();
    if (r.match) {
      S.likes = S.likes.filter(x => x.id !== u.id);
      renderLikes();
      loadMatches();
      showMatch(r.match);
    } else {
      toast('Curtida enviada! Se ele/curtir de volta, é match 💚');
      S.likes = S.likes.filter(x => x.id !== u.id);
      renderLikes();
    }
    loadFeed();
  } catch (e) { toast(e.message); }
};

/* ---------------- matches & chat ---------------- */
async function loadMatches() {
  if (!S.me) return;
  try {
    const r = await api('/matches');
    S.matches = r.matches;
    renderMatches();
  } catch (e) {}
}

function renderMatches() {
  const wrap = $('#matchList');
  $('#matchesEmpty').hidden = S.matches.length > 0;
  wrap.innerHTML = S.matches.map(m => `
    <div class="m-row" data-id="${m.id}">
      <div class="m-ava">${avatarHTML(m.user)}</div>
      <div class="m-txt">
        <b>${esc(m.user.name)} ${m.user.online ? '<i class="dot"></i>' : ''}</b>
        <p>${m.last ? esc(m.last) : 'Deu match! Diga oi 👋'}</p>
      </div>
      ${m.unread ? `<span class="m-unread">${m.unread}</span>` : ''}
    </div>`).join('');
  wrap.querySelectorAll('.m-row').forEach(row => {
    row.onclick = () => {
      const m = S.matches.find(x => x.id === row.dataset.id);
      if (m) openChat(m);
    };
  });
}

async function openChat(m) {
  S.chat = m;
  $('#chatWrap').hidden = false;
  $('#chatName').textContent = m.user.name;
  $('#chatStatus').textContent = m.user.online ? '● online agora' : 'offline';
  $('#chatAvatar').innerHTML = avatarHTML(m.user);
  $('#chatText').value = '';
  await refreshMsgs();
  $('#chatText').focus();
  clearInterval(S.chatTimer);
  S.chatTimer = setInterval(refreshMsgs, 2600);
}

function closeChat() {
  clearInterval(S.chatTimer);
  S.chatTimer = null;
  S.chat = null;
  $('#chatWrap').hidden = true;
}
$('#chatBack').onclick = () => { closeChat(); loadMatches(); };

async function refreshMsgs() {
  if (!S.chat) return;
  try {
    const r = await api('/messages?matchId=' + S.chat.id);
    renderMsgs(r.messages, r.other);
    S.chat.user = r.other;
    $('#chatStatus').textContent = r.other.online ? '● online agora' : 'offline';
    const mm = S.matches.find(x => x.id === S.chat.id);
    if (mm) { mm.unread = 0; mm.last = r.messages.length ? r.messages[r.messages.length - 1].text : mm.last; }
    updateBadges();
  } catch (e) {}
}

function renderMsgs(msgs, other) {
  const box = $('#chatMsgs');
  const prevLen = box._len || 0;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 90;
  let html = `<div class="sys-msg">💚 Vocês deram match — haha boa sorte tá 🆗</div>`;
  html += msgs.map(m => {
    const mine = m.from === S.me.id;
    const t = new Date(m.ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    return `<div class="bub ${mine ? 'me' : 'them'}">
      ${esc(m.text)}<div class="bub-time">${t}</div>
    </div>`;
  }).join('');

  box.innerHTML = html;
  box._len = msgs.length;
  if (atBottom || msgs.length !== prevLen) box.scrollTop = box.scrollHeight;
}

$('#chatForm').onsubmit = async e => {
  e.preventDefault();
  if (!S.chat) return;
  const input = $('#chatText');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  try {
    await api('/messages', { method: 'POST', body: { matchId: S.chat.id, text } });
    await refreshMsgs();
    $('#chatMsgs').scrollTop = $('#chatMsgs').scrollHeight;
  } catch (ex) { toast(ex.message); }
};

/* ---------------- perfil ---------------- */
function fillProfile() {
  const me = S.me;
  if (!me) return;
  $('#pAvatar').innerHTML = avatarHTML(me);
  $('#pName').value = me.name || '';
  $('#pAge').value = me.age || '';
  $('#pGender').value = me.gender || 'f';
  $('#pSeek').value = me.seeking || 'both';
  $('#pIdeo').value = me.ideology || 'outro';
  $('#pCity').value = me.city || '';
  $('#pBio').value = me.bio || '';
  $('#pUsername').textContent = me.guest ? 'modo visitante' : '@' + (me.username || '');
  // campo de servidor: sempre visível (vazio = padrão do build)
  const srvRow = $('#serverRow');
  srvRow.hidden = false;
  $('#pServer').value = String(localStorage.getItem('pm_server') || '');
  $('#pServer').placeholder = window.PM_DEFAULT_SERVER
    ? 'padrão: servidor nuvem (deixe vazio)' : 'http://192.168.0.10:8080';
  renderTagPicker(me.interests || []);
  updateStats();
}

function renderTagPicker(selected) {
  $('#tagsPicker').innerHTML = ALL_TAGS.map(t =>
    `<button type="button" class="tag-pick${selected.includes(t) ? ' on' : ''}" data-t="${esc(t)}">${esc(t)}</button>`
  ).join('');
  $('#tagsPicker').querySelectorAll('.tag-pick').forEach(b => {
    b.onclick = () => {
      const on = $$('#tagsPicker .tag-pick.on');
      if (!b.classList.contains('on') && on.length >= 8) { toast('Máximo de 8 interesses'); return; }
      b.classList.toggle('on');
      $('#intHint').textContent = `${$$('#tagsPicker .tag-pick.on').length}/8 escolhidos`;
    };
  });
  $('#intHint').textContent = `${selected.length}/8 escolhidos`;
}

async function updateStats() {
  try {
    const [l, m] = await Promise.all([api('/likes'), api('/matches')]);
    $('#stLikes').textContent = l.users.length;
    $('#stMatches').textContent = m.matches.length;
  } catch (e) {}
}

$('#btnSave').onclick = async () => {
  if (!S.me) return;
  const age = Number($('#pAge').value);
  if (!age || age < 18 || age > 99) { toast('Idade precisa ser 18–99'); return; }
  const interests = $$('#tagsPicker .tag-pick.on').map(b => b.dataset.t);
  // servidor remoto (só no APK): aceita vazio = modo local
  if (!$('#serverRow').hidden) {
    let srv = $('#pServer').value.trim().replace(/\/+$/, '');
    if (srv && !/^https?:\/\//.test(srv)) srv = 'http://' + srv;
    if (srv) localStorage.setItem('pm_server', srv);
    else localStorage.removeItem('pm_server');
  }
  try {
    const r = await api('/me', { method: 'PUT', body: {
      name: $('#pName').value,
      age,
      gender: $('#pGender').value,
      seeking: $('#pSeek').value,
      ideology: $('#pIdeo').value,
      city: $('#pCity').value,
      bio: $('#pBio').value,
      interests
    }});
    S.me = r.me;
    fillProfile();
    toast('Perfil salvo! 💾');
    loadFeed();
  } catch (e) { toast(e.message); }
};

$('#pPhoto').onchange = async e => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  if (!/^image\//.test(file.type)) { toast('Escolha um arquivo de imagem'); return; }
  if (file.size > 12 * 1024 * 1024) { toast('Imagem muito grande (máx 12 MB)'); return; }
  try {
    const dataUrl = await shrinkImage(file);
    const r = await api('/me', { method: 'PUT', body: { photo: dataUrl } });
    S.me = r.me;
    $('#pAvatar').innerHTML = avatarHTML(S.me);
    toast('Foto atualizada! 📷');
  } catch (e2) { toast(e2.message || 'Não deu pra enviar a foto'); }
  e.target.value = '';
};

function shrinkImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Falha ao ler o arquivo.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('Arquivo de imagem inválido.'));
      img.onload = () => {
        const max = 640;
        let { width: w, height: h } = img;
        if (w > max || h > max) {
          const s = Math.min(max / w, max / h);
          w = Math.round(w * s); h = Math.round(h * s);
        }
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(c.toDataURL('image/jpeg', 0.72));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

/* ---------------- localização ---------------- */
function updateLocBanner() {
  $('#locBanner').hidden = !!(S.me && S.me.hasLoc);
}

function askLocation() {
  if (!navigator.geolocation) { toast('Seu navegador não tem geolocalização'); return; }
  toast('Pegando sua localização…');
  navigator.geolocation.getCurrentPosition(async pos => {
    try {
      const r = await api('/me', { method: 'PUT', body: {
        lat: pos.coords.latitude, lng: pos.coords.longitude
      }});
      S.me = r.me;
      updateLocBanner();
      toast('Localização atualizada! 📍');
      loadFeed();
    } catch (e) { toast(e.message); }
  }, () => {
    toast('Não foi possível acessar a localização 😕');
  }, { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
}
$('#btnLocBanner').onclick = askLocation;
$('#btnLoc').onclick = askLocation;

/* ---------------- sheets ---------------- */
function openSheet(sel) {
  $('#backdrop').hidden = false;
  $(sel).hidden = false;
}
function closeSheets() {
  $('#backdrop').hidden = true;
  ['#ageSheet', '#likeSheet', '#reportSheet', '#adminSheet'].forEach(sel => {
    const el = $(sel); if (el) el.hidden = true;
  });
}
$('#backdrop').onclick = closeSheets;

/* ---------------- polling "online" ---------------- */
function startPolling() {
  stopPolling();
  tick();
  S.pollTimer = setInterval(tick, 4500);
}
function stopPolling() {
  clearInterval(S.pollTimer);
  clearInterval(S.chatTimer);
  S.pollTimer = null;
  S.chatTimer = null;
}

async function tick() {
  if (!S.token || !S.me) return;
  try {
    const u = await api('/updates');
    const prev = S.counts;
    if (u.likes > prev.likes) toast('👀 Alguém curtiu você!');
    if (u.matches > prev.matches) toast('💚 Você tem um novo match!');
    if (u.unread > prev.unread && !S.chat) toast('💬 Nova mensagem!');
    S.counts = u;
    updateBadges();
    if (S.view === 'likes' && u.likes !== prev.likes) loadLikes();
    if (S.view === 'matches' && u.matches !== prev.matches) loadMatches();
  } catch (e) {}
}

function updateBadges() {
  const unread = S.matches.reduce((a, m) => a + (m.unread || 0), 0);
  setBadge('#badgeLikes', S.counts.likes);
  setBadge('#badgeMsgs', unread);
}
function setBadge(sel, n) {
  const el = $(sel);
  el.hidden = !n;
  if (n) el.textContent = n > 99 ? '99+' : n;
}

/* ---------------- botão voltar (Android) ---------------- */
// retorna true se algo estava aberto e foi fechado
window.onBackPress = function () {
  if (!$('#matchOverlay').hidden) { $('#matchOverlay').hidden = true; return true; }
  if (!$('#backdrop').hidden) { closeSheets(); return true; }
  if (!$('#chatWrap').hidden) { closeChat(); loadMatches(); return true; }
  if (S.view && S.view !== 'deck') { setView('deck'); return true; }
  return false;
};

/* ---------------- start ---------------- */
(async function init() {
  // sessão carregada ao sair do app empacotado pro servidor (#t=token)
  const m = location.hash.match(/^#t=(.+)$/);
  if (m) {
    try {
      localStorage.setItem('pm_token', decodeURIComponent(m[1]));
      S.token = decodeURIComponent(m[1]);
    } catch (e) {}
    history.replaceState(null, '', location.pathname);
  }
  // auto-update: compara versão do servidor com a do app
  checkVersion();
  setInterval(checkVersion, 120000);
  syncAgeUI();
  if (S.token) {
    // tenta reconectar5× (blips de rede não deslogam o usuário)
    for (let i = 0; i < 5; i++) {
      try { await boot(); return; }
      catch (e) {
        const net = /Sem conexão|indisponível/i.test(e.message || '');
        if (!net) { logoutLocal(); return; }
        if (i === 0) {
          $('#view-auth').hidden = false;
          toast('📡 Sem conexão — reconectando…');
        }
        await new Promise(r => setTimeout(r, 5000));
      }
    }
    logoutLocal();
    return;
  }
  $('#view-auth').hidden = false;
})();

/* ---------------- painel do administrador ---------------- */
const REASON_LABEL = {
  perfil_falso: 'Perfil falso', foto_ruim: 'Foto inadequada', assedio: 'Assédio',
  golpe: 'Golpe', menor: 'Menor de idade', discurso_odio: 'Discurso de ódio', outro: 'Outro'
};
$('#btnAdmin').onclick = async () => {
  openSheet('#adminSheet');
  await loadAdmin();
};
$('#admClose').onclick = () => closeSheets();

async function loadAdmin() {
  try {
    const r = await api('/admin');
    S.admin = r;
    const s = r.stats;
    $('#admStats').innerHTML = [
      ['👥 Contas', s.reais], ['👀 Online', s.online], ['💚 Matches', s.matches],
      ['💬 Mensagens', s.mensagens], ['🚩 Denúncias', s.denunciasAbertas],
      ['👍 Curtidas hoje', s.curtidasHoje], ['🎁 Anúncios hoje', s.anunciosHoje],
      ['👑 Premium', s.premium]
    ].map(([k, v]) => `<div class="adm-stat"><b>${v}</b><span>${k}</span></div>`).join('');

    $('#admReports').innerHTML = r.reports.length ? r.reports.map(x => `
      <div class="adm-row ${x.status !== 'aberta' ? 'done' : ''}">
        <div class="adm-txt">
          <b>${esc(x.targetName || '—')}</b> · ${esc(REASON_LABEL[x.reason] || x.reason)}
          <small>por ${esc(x.by)} · ${new Date(x.ts).toLocaleString('pt-BR')}</small>
          ${x.note ? `<small class="adm-note">"${esc(x.note)}"</small>` : ''}
        </div>
        ${x.status === 'aberta' ? `
          <div class="adm-acts">
            <button type="button" data-act="report_done" data-report="${x.id}">✔ Resolver</button>
            <button type="button" data-act="report_dismiss" data-report="${x.id}">✖ Ignorar</button>
            ${x.targetStillExists ? `<button type="button" class="danger" data-act="delete" data-user="${x.targetId}">🗑️ Excluir perfil</button>` : ''}
          </div>` : `<span class="adm-badge">${x.status}</span>`}
      </div>`).join('') : '<p class="hint">Nenhuma denúncia. 🎉</p>';

    $('#admCodes').innerHTML = (r.codes && r.codes.length) ? r.codes.map(c => `
      <div class="adm-row ${c.used ? 'done' : ''}">
        <div class="adm-txt">
          <b class="mono">${esc(c.code)}</b>
          <small>${c.days} dias · ${c.used ? 'usado por ' + esc(c.usedBy) : 'disponível'}</small>
        </div>
        ${c.used ? '' : `<div class="adm-acts"><button type="button" data-act="copycode" data-code="${esc(c.code)}">📋 Copiar</button></div>`}
      </div>`).join('') : '<p class="hint">Nenhum código gerado ainda.</p>';

    $('#admUsers').innerHTML = r.users.map(u => `
      <div class="adm-row">
        <div class="adm-txt">
          <b>${esc(u.name)}</b> ${u.banned ? '🚫' : ''}${u.verified ? '✅' : ''}
          <small>@${esc(u.username || '')} · ${u.age} · ${esc(IDEO_LABELS[u.ideology] || u.ideology)} · ${esc(u.city || '')}</small>
          <small>${u.online ? '● online' : 'offline'} · ${u.likesHoje} likes hoje${u.premium ? ` · 👑 Premium${u.premiumDaysLeft > 0 ? ' (' + u.premiumDaysLeft + 'd)' : ''}` : ''}${u.reports ? ` · 🚩 ${u.reports}` : ''}${u.guest ? ' · visitante' : ''}</small>
        </div>
        <div class="adm-acts">
          <button type="button" data-act="${u.banned ? 'unban' : 'ban'}" data-user="${u.id}">${u.banned ? '↩ Liberar' : '🚫 Banir'}</button>
          <button type="button" data-act="verify" data-user="${u.id}">${u.verified ? '✅ Tirar selo' : '✅ Verificar'}</button>
          <button type="button" data-act="${u.premium ? 'unpremium' : 'premium'}" data-user="${u.id}">${u.premium ? '👑 Remover Premium' : '👑 Dar Premium'}</button>
          <button type="button" class="danger" data-act="delete" data-user="${u.id}">🗑️</button>
        </div>
      </div>`).join('');
  } catch (e) { toast(e.message); closeSheets(); }
}

$('#admGenCode').onclick = async () => {
  try {
    const r = await api('/admin/action', { method: 'POST', body: { action: 'gen_code', days: 30 } });
    await loadAdmin();
    try { await navigator.clipboard.writeText(r.code); toast('Código ' + r.code + ' copiado 📋'); }
    catch (e) { alert('Código: ' + r.code); }
  } catch (e) { toast(e.message); }
};

$('#adminSheet').onclick = async e => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  if (act === 'copycode') {
    try { await navigator.clipboard.writeText(b.dataset.code); toast('Código copiado 📋'); }
    catch (err) { alert('Código: ' + b.dataset.code); }
    return;
  }
  const label = { ban: 'banir', unban: 'liberar', verify: 'mudar o selo de', delete: 'EXCLUIR DEFINITIVAMENTE', report_done: 'resolver', report_dismiss: 'ignorar', premium: 'dar Premium pra', unpremium: 'remover Premium de' }[act] || act;
  if ((act === 'delete') && !confirm('Excluir esta conta de vez? Não tem como desfazer.')) return;
  if (act !== 'delete' && act !== 'report_done' && act !== 'report_dismiss' && !confirm(`Confirma ${label} este perfil?`)) return;
  try {
    await api('/admin/action', { method: 'POST', body: {
      action: act, targetId: b.dataset.user || undefined, reportId: b.dataset.report || undefined
    }});
    toast('Feito ✅');
    await loadAdmin();
    loadFeed(); loadMatches(); loadLikes();
  } catch (e) { toast(e.message); }
};

/* ---------------- excluir a própria conta ---------------- */
$('#btnDeleteAccount').onclick = async () => {
  if (S.me && S.me.guest) {
    if (!confirm('Excluir sua conta de visitante? Suas curtidas e conversas serão apagadas.')) return;
    try {
      await api('/deleteAccount', { method: 'POST', body: { confirm: true, reason: 'visitante' } });
      logoutLocal();
      toast('Conta excluída. Até nunca mais 👋');
    } catch (e) { toast(e.message); }
    return;
  }
  const pw = prompt('Pra excluir sua conta, digite sua SENHA.\n\nIsso apaga perfil, fotos, curtidas, matches e mensagens. Não tem volta.');
  if (pw === null) return;
  if (!confirm('Última confirmação: excluir sua conta DEFINITIVAMENTE?')) return;
  try {
    await api('/deleteAccount', { method: 'POST', body: { confirm: true, password: pw } });
    logoutLocal();
    toast('Sua conta foi excluída. 👋');
  } catch (e) { toast(e.message); }
};
