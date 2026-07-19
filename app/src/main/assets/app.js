'use strict';
/* ============ native bridge ============ */
const _pending = {};
window.__nativeResolve = function (id, ok, data) {
  const p = _pending[id]; if (!p) return; delete _pending[id];
  ok ? p.resolve(data) : p.reject(new Error(data || 'native error'));
};
function nativeGet(url) {
  return new Promise((res, rej) => {
    if (!(window.Android && window.Android.httpGet)) return rej(new Error('no native bridge'));
    const id = 'r' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
    _pending[id] = { resolve: res, reject: rej };
    try { window.Android.httpGet(url, id); } catch (e) { delete _pending[id]; rej(e); }
  });
}
async function apiGet(url) {
  try { const r = await fetch(url, { cache: 'no-store' }); if (r.ok) return await r.json(); } catch (e) {}
  const txt = await nativeGet(url); return JSON.parse(txt);
}

/* ============ persistence ============ */
const store = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem('hnk.' + k)); return v == null ? d : v; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('hnk.' + k, JSON.stringify(v)); } catch (e) {} }
};
let saves = store.get('saves', []);
let highlights = store.get('highlights', []);
function pick(it) { return { id: it.id, title: it.title, url: it.url, by: it.by, time: it.time, score: it.score, descendants: it.descendants, ts: Date.now() }; }
function isSaved(id) { return saves.some(s => s.id === id); }
function toggleSave(it) {
  if (isSaved(it.id)) { saves = saves.filter(s => s.id !== it.id); toast('Removed from Saved'); }
  else { saves.unshift(pick(it)); toast('★ Saved'); track('save', { id: it.id, dom: it.url ? domainOf(it.url) : '', title: it.title }); }
  store.set('saves', saves); if (window.HNK && HNK.mirror) HNK.mirror('saves', saves); refreshSaveUI(it.id);
}
function refreshSaveUI(id) {
  document.querySelectorAll('.star[data-id="' + id + '"]').forEach(b => b.classList.toggle('on', isSaved(id)));
  if (curStory && curStory.id === id) {
    const pb = $('#panelSave'); pb.classList.toggle('on', isSaved(id)); pb.innerHTML = isSaved(id) ? '&#x2605;' : '&#x2606;';
  }
}

/* ============ telemetry (feeds the ML pipeline) ============ */
function track(type, p) { try { if (window.HNK && HNK.track) HNK.track(type, p || {}); } catch (e) {} }
let impObserver = null, seenImp = new Set();
function watchImpression(cardEl, it) {
  if (!('IntersectionObserver' in window)) return;
  if (!impObserver) {
    impObserver = new IntersectionObserver(es => {
      es.forEach(e => {
        if (e.isIntersecting) {
          const d = e.target.__it; if (d && !seenImp.has(d.id)) { seenImp.add(d.id); track('impression', { id: d.id, dom: d.url ? domainOf(d.url) : '', title: d.title }); if (window.HNK && HNK.markSeen) HNK.markSeen(d.id); }
          impObserver.unobserve(e.target);
        }
      });
    }, { root: feedEl, threshold: 0.6 });
  }
  cardEl.__it = it; impObserver.observe(cardEl);
}

/* ============ HN api ============ */
const HN = 'https://hacker-news.firebaseio.com/v0/';
const ALGOLIA = 'https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=40&query=';
const FEEDS = [
  { key: 'top', label: 'Top', ep: 'topstories' },
  { key: 'discover', label: '◆ Discover', special: 'discover' },
  { key: 'foryou', label: 'For You', special: 'foryou' },
  { key: 'new', label: 'New', ep: 'newstories' },
  { key: 'best', label: 'Best', ep: 'beststories' },
  { key: 'ask', label: 'Ask', ep: 'askstories' },
  { key: 'show', label: 'Show', ep: 'showstories' },
  { key: 'job', label: 'Jobs', ep: 'jobstories' },
  { key: 'saved', label: '★ Saved', special: 'saved' },
];
const PAGE = 18;
const itemCache = new Map();
function getItem(id) {
  if (itemCache.has(id)) return itemCache.get(id);
  const p = apiGet(HN + 'item/' + id + '.json').catch(() => null);
  itemCache.set(id, p); return p;
}

/* ============ state ============ */
let feed = FEEDS[0];
let ids = [], cursor = 0, loading = false, io = null;
let curStory = null, curView = 'web';
let cache = { reader: {}, comments: {} };
let searchMode = false;
let freshQueue = [], seenIds = new Set(), pollTimer = null;

/* ============ dom ============ */
const $ = s => document.querySelector(s);
const feedEl = $('#feed'), tabsEl = $('#tabs'), loaderEl = $('#feedLoader');
const panel = $('#panel'), panelBody = $('#panelBody'), panelMeta = $('#panelMeta');
const toastEl = $('#toast'), hlBtn = $('#hlBtn'), newPill = $('#newPill');

/* ============ helpers ============ */
function domainOf(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }
function ago(ts) {
  const s = Math.max(1, Math.floor(Date.now() / 1000 - ts));
  for (const [sec, l] of [[31536000, 'y'], [2592000, 'mo'], [86400, 'd'], [3600, 'h'], [60, 'm']]) if (s >= sec) return Math.floor(s / sec) + l;
  return s + 's';
}
function esc(t) { const d = document.createElement('div'); d.textContent = t == null ? '' : t; return d.innerHTML; }
function toast(msg, ms = 1800) { toastEl.textContent = msg; toastEl.classList.remove('hidden'); clearTimeout(toast._t); toast._t = setTimeout(() => toastEl.classList.add('hidden'), ms); }
function stripHtml(h) { const d = document.createElement('div'); d.innerHTML = h || ''; return d.textContent || ''; }
const STOPW = new Set('the a an and or of to in for on with is are was were be been this that these those how why what which who your you our their from into over about using use new show ask tell why does can will more most just like also has have had not but out get why'.split(' '));
function tokens(s) { return (s || '').toLowerCase().match(/[a-z0-9]{4,}/g) || []; }
function typeset(el) {
  if (!window.renderMathInElement || !el) return;
  try {
    renderMathInElement(el, {
      delimiters: [{ left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false },
      { left: '\\(', right: '\\)', display: false }, { left: '\\[', right: '\\]', display: true }],
      throwOnError: false, ignoredTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code']
    });
  } catch (e) {}
}

/* ============ tabs ============ */
function buildTabs() {
  tabsEl.innerHTML = '';
  FEEDS.forEach(f => {
    const b = document.createElement('button');
    b.className = 'tab' + (!searchMode && f.key === feed.key ? ' active' : '');
    b.textContent = f.label;
    b.onclick = () => { searchMode = false; $('#searchRow').classList.add('hidden'); feed = f; loadFeed(); };
    tabsEl.appendChild(b);
  });
}

/* ============ feed ============ */
async function loadFeed() {
  buildTabs();
  stopPoll();
  feedEl.className = 'feed' + (searchMode ? ' searching' : '');
  feedEl.scrollTop = 0; feedEl.innerHTML = '';
  newPill.classList.add('hidden'); freshQueue = [];
  if (feed.special === 'saved') return renderSaved();
  if (feed.special === 'discover') return renderDiscover();
  if (feed.special === 'foryou') return renderForYou();
  if (searchMode) return; // handled by runSearch
  for (let i = 0; i < 6; i++) { const s = document.createElement('div'); s.className = 'skel'; feedEl.appendChild(s); }
  ids = []; cursor = 0; loading = true;
  try { ids = await apiGet(HN + feed.ep + '.json') || []; }
  catch (e) { feedEl.innerHTML = '<div class="center-note">Could not load feed.<br>Check network.</div>'; loading = false; return; }
  feedEl.innerHTML = '';
  const sentinel = document.createElement('div'); sentinel.id = 'sentinel'; sentinel.style.height = '1px';
  feedEl.appendChild(sentinel); setupObserver(sentinel);
  loading = false; await loadMore();
  seenIds = new Set(ids.slice(0, 60));
  if (feed.key === 'top' || feed.key === 'new') startPoll();
}
async function loadMore() {
  if (loading || cursor >= ids.length) return;
  loading = true; loaderEl.classList.remove('hidden');
  const slice = ids.slice(cursor, cursor + PAGE); cursor += slice.length;
  const items = await Promise.all(slice.map(getItem));
  const sentinel = $('#sentinel');
  let rank = feedEl.querySelectorAll('.card').length;
  items.forEach(it => { if (it && it.title) { rank++; feedEl.insertBefore(renderCard(it, rank), sentinel); } });
  typeset(feedEl);
  loaderEl.classList.add('hidden'); loading = false;
}
function setupObserver(sentinel) {
  if (io) io.disconnect();
  io = new IntersectionObserver(es => { if (es[0].isIntersecting) loadMore(); }, { root: feedEl, rootMargin: '600px' });
  io.observe(sentinel);
}
function renderCard(it, rank, fresh) {
  const card = document.createElement('article'); card.className = 'card' + (fresh ? ' fresh' : '');
  const dom = it.url ? domainOf(it.url) : 'news.ycombinator.com';
  card.innerHTML =
    (rank ? '<div class="rank">' + rank + '</div>' : '') +
    '<div class="card-main">' +
      '<h3 class="card-title">' + esc(it.title || '(untitled)') + '</h3>' +
      '<div class="card-sub">' +
        '<span class="domain">' + esc(dom) + '</span>' +
        '<span class="badge-pts">▲ ' + (it.score || 0) + '</span>' +
        '<span class="dotsep"></span><span>' + esc(it.by || '') + '</span>' +
        '<span class="dotsep"></span><span>' + ago(it.time || 0) + '</span>' +
      '</div>' +
    '</div>' +
    '<div class="card-actions">' +
      '<button class="star' + (isSaved(it.id) ? ' on' : '') + '" data-id="' + it.id + '" title="Save">' + (isSaved(it.id) ? '★' : '☆') + '</button>' +
      '<div class="chip cmts">💬 ' + (it.descendants || 0) + '</div>' +
    '</div>';
  card.querySelector('.star').onclick = (e) => { e.stopPropagation(); toggleSave(it); e.currentTarget.textContent = isSaved(it.id) ? '★' : '☆'; };
  card.onclick = () => openStory(it);
  watchImpression(card, it);
  return card;
}

/* ============ For You ============ */
function affinity() {
  const dom = {}, kw = {};
  saves.forEach(s => { if (s.url) { const d = domainOf(s.url); dom[d] = (dom[d] || 0) + 1; } tokens(s.title).forEach(t => { if (!STOPW.has(t)) kw[t] = (kw[t] || 0) + 1; }); });
  return { dom, kw };
}
function scoreStory(it, m) {
  let sc = 0; const d = it.url ? domainOf(it.url) : '';
  if (m.dom[d]) sc += 4 * m.dom[d];
  tokens(it.title).forEach(t => { if (m.kw[t]) sc += m.kw[t]; });
  return sc;
}
async function renderForYou() {
  if (!saves.length) {
    feedEl.innerHTML = '<div class="center-note">Save a few stories (☆) and <b>For You</b> learns your taste —<br>ranking fresh HN posts by the domains &amp; topics you keep.</div>';
    return;
  }
  feedEl.innerHTML = '<div class="spinner"></div>';
  const m = affinity();
  let pool = [];
  try {
    const [t, b] = await Promise.all([apiGet(HN + 'topstories.json'), apiGet(HN + 'beststories.json')]);
    pool = Array.from(new Set([...(t || []).slice(0, 90), ...(b || []).slice(0, 60)]));
  } catch (e) { feedEl.innerHTML = '<div class="center-note">Network needed to build For You.</div>'; return; }
  const items = (await Promise.all(pool.map(getItem))).filter(it => it && it.title && !isSaved(it.id));
  const ranked = items.map(it => ({ it, sc: scoreStory(it, m) })).filter(x => x.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, 40);
  feedEl.innerHTML = '';
  const top = document.createElement('div'); top.className = 'section-label';
  top.textContent = 'Ranked from ' + saves.length + ' saves · ' + ranked.length + ' matches';
  feedEl.appendChild(top);
  if (!ranked.length) { feedEl.insertAdjacentHTML('beforeend', '<div class="center-note">No strong matches right now — save more to sharpen it.</div>'); return; }
  ranked.forEach((x, i) => feedEl.appendChild(renderCard(x.it, i + 1)));
  typeset(feedEl);
}

/* ============ Discover (ML pipeline output) ============ */
function attachWhy(cardEl, it) {
  if (!(window.HNK && HNK.explain)) return;
  const reasons = HNK.explain(it);
  if (!reasons.length) return;
  const main = cardEl.querySelector('.card-main'); if (!main) return;
  const btn = document.createElement('button'); btn.className = 'why-btn'; btn.textContent = 'ⓘ why';
  const box = document.createElement('div'); box.className = 'why-box hidden';
  box.innerHTML = 'Matched your behavior: ' + reasons.map(r => '<span class="why-chip">' + esc(r.k) + ' <b>+' + r.w.toFixed(2) + '</b></span>').join(' ');
  btn.onclick = (e) => { e.stopPropagation(); box.classList.toggle('hidden'); };
  main.appendChild(btn); main.appendChild(box);
}
async function renderDiscover() {
  feedEl.innerHTML = '';
  const disc = (window.HNK && HNK.freshest) ? HNK.freshest('discover') : store.get('discover', null);
  const model = (window.HNK && HNK.freshest) ? HNK.freshest('model') : store.get('model', null);
  const head = document.createElement('div'); head.className = 'lib-head';
  head.innerHTML = '<h2>◆ Discover</h2><button class="btn-primary" id="runBtn">Run pipeline</button>';
  feedEl.appendChild(head);
  head.querySelector('#runBtn').onclick = async function () {
    this.textContent = 'Training…'; this.disabled = true;
    try { if (window.HNK && HNK.pipeline) await HNK.pipeline.run('manual'); } catch (e) {}
    renderDiscover();
  };

  // interpretable model card
  if (model) {
    const mc = document.createElement('div'); mc.className = 'summary';
    const feats = (model.top || []).map(f => '<span class="pm-chip" style="color:var(--ai)">' + esc(f.k.replace('dom:', '🌐 ').replace('kw:', '# ')) + ' <b>+' + f.w.toFixed(2) + '</b></span>').join(' ');
    mc.innerHTML = '<h4>◆ On-device model</h4>' +
      '<div style="color:var(--fg2);font-size:13px;margin-bottom:8px">' + (model.events || 0) + ' events · ' + (model.size || 0) + ' features in BST · trained ' + ago(Math.floor(model.at / 1000)) + ' ago</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:6px">' + (feats || '<span style="color:var(--fg3)">learning…</span>') + '</div>' +
      '<div class="src">Log-odds implicit-feedback weights · recency-decayed · scheduled + on-launch</div>';
    feedEl.appendChild(mc);
  }

  if (!disc || !disc.ids || !disc.ids.length) {
    const trained = model && model.events;
    feedEl.insertAdjacentHTML('beforeend', trained
      ? '<div class="center-note">You\'ve already seen everything matching your taste.<br>New unseen stories will surface as HN refreshes —<br>the model retrains in the background every ~15 min.</div>'
      : '<div class="center-note">The pipeline hasn\'t produced a list yet.<br>Browse a bit (scroll, open, save, highlight) to generate signals,<br>then it runs on a schedule — or tap <b>Run pipeline</b>.</div>');
    return;
  }
  feedEl.insertAdjacentHTML('beforeend', '<div class="section-label">Ranked for you by behavior · updated ' + ago(Math.floor(disc.at / 1000)) + ' ago</div>');
  const items = (await Promise.all(disc.ids.map(getItem))).filter(it => it && it.title);
  items.forEach((it, i) => { const c = renderCard(it, i + 1); attachWhy(c, it); feedEl.appendChild(c); });
  typeset(feedEl);
}

/* ============ Saved library ============ */
function renderSaved() {
  feedEl.innerHTML = '';
  const head = document.createElement('div'); head.className = 'lib-head';
  head.innerHTML = '<h2>★ Saved</h2><div style="display:flex;gap:8px"><button class="btn-ghost" id="expBtn">Export MD</button></div>';
  feedEl.appendChild(head);
  if (!saves.length && !highlights.length) { feedEl.insertAdjacentHTML('beforeend', '<div class="center-note">Nothing saved yet.<br>Tap ☆ on a story, or highlight text in Reader.</div>'); }
  head.querySelector('#expBtn').onclick = exportMarkdown;
  if (saves.length) {
    feedEl.insertAdjacentHTML('beforeend', '<div class="section-label">Stories · ' + saves.length + '</div>');
    saves.forEach((s, i) => feedEl.appendChild(renderCard(s, i + 1)));
  }
  if (highlights.length) {
    feedEl.insertAdjacentHTML('beforeend', '<div class="section-label">Highlights · ' + highlights.length + '</div>');
    highlights.forEach(h => {
      const el = document.createElement('div'); el.className = 'hl-item';
      el.innerHTML = '<div class="q">“' + esc(h.text) + '”</div><div class="from">— ' + esc(h.storyTitle || 'story') + '</div>';
      el.onclick = () => openStory({ id: h.storyId, title: h.storyTitle, url: h.url }, 'reader');
      feedEl.appendChild(el);
    });
  }
  typeset(feedEl);
}
function exportMarkdown() {
  let md = '# HN Kiosk — Saved\n\n_' + new Date().toString() + '_\n\n## Stories\n\n';
  saves.forEach(s => { md += '- [' + (s.title || '') + '](' + (s.url || ('https://news.ycombinator.com/item?id=' + s.id)) + ') — ▲' + (s.score || 0) + '\n'; });
  md += '\n## Highlights\n\n';
  const byStory = {};
  highlights.forEach(h => { (byStory[h.storyTitle] = byStory[h.storyTitle] || []).push(h); });
  Object.keys(byStory).forEach(t => { md += '### ' + t + '\n\n'; byStory[t].forEach(h => md += '> ' + h.text + '\n\n'); });
  openModal('Export — Markdown', md);
}

/* ============ live new-entry polling ============ */
function startPoll() { stopPoll(); pollTimer = setInterval(pollNew, 45000); }
function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
async function pollNew() {
  if (panel.classList.contains('open')) return;
  let head;
  try { head = await apiGet(HN + (feed.ep || 'newstories') + '.json'); } catch (e) { return; }
  if (!head) return;
  const incoming = head.slice(0, 40).filter(id => !seenIds.has(id));
  incoming.forEach(id => seenIds.add(id));
  if (incoming.length) { freshQueue = incoming.concat(freshQueue).slice(0, 40); showPill(); }
}
function showPill() {
  if (!freshQueue.length) return;
  newPill.textContent = '▲ ' + freshQueue.length + ' new ' + (freshQueue.length === 1 ? 'story' : 'stories');
  newPill.classList.remove('hidden');
}
newPill.onclick = async () => {
  const q = freshQueue.slice(0, 12); freshQueue = freshQueue.slice(12);
  newPill.classList.add('hidden');
  const items = (await Promise.all(q.map(getItem))).filter(it => it && it.title);
  const first = feedEl.querySelector('.card') || $('#sentinel');
  items.reverse().forEach(it => { const c = renderCard(it, 0, true); feedEl.insertBefore(c, feedEl.firstChild); });
  typeset(feedEl); feedEl.scrollTop = 0;
  if (freshQueue.length) showPill();
  toast(items.length + ' fresh stories added');
};

/* ============ panel ============ */
let openAt = 0;
async function openStory(it, forceView) {
  const full = (await getItem(it.id)) || it;
  curStory = full; cache = { reader: {}, comments: {} };
  openAt = Date.now();
  track('open', { id: full.id, dom: full.url ? domainOf(full.url) : '', title: full.title });
  if (window.HNK && HNK.markSeen) HNK.markSeen(full.id);
  const dom = full.url ? domainOf(full.url) : 'HN discussion';
  panelMeta.innerHTML =
    '<div class="pm-title">' + esc(full.title || '') + '</div>' +
    '<div class="pm-chips">' +
      '<span class="pm-chip">▲ ' + (full.score || 0) + '</span>' +
      '<span class="pm-chip">' + esc(full.by || '') + '</span>' +
      '<span class="pm-chip">' + ago(full.time || 0) + '</span>' +
      '<span class="pm-chip">' + (full.descendants || 0) + ' comments</span>' +
      '<span class="pm-chip" style="color:var(--accent)">' + esc(dom) + '</span>' +
    '</div>';
  typeset(panelMeta);
  refreshSaveUI(full.id);
  panel.classList.add('open'); panel.setAttribute('aria-hidden', 'false');
  curView = forceView || (full.url ? 'reader' : 'comments');
  document.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.view === curView));
  showView(curView);
}
function closePanel() {
  if (curStory && openAt) track('dwell', { id: curStory.id, dom: curStory.url ? domainOf(curStory.url) : '', title: curStory.title, ms: Date.now() - openAt });
  openAt = 0;
  panel.classList.remove('open'); panel.setAttribute('aria-hidden', 'true'); hlBtn.classList.add('hidden'); curStory = null;
}
window.__onAndroidBack = function () {
  if (!$('#modal').classList.contains('hidden')) { closeModal(); return true; }
  if (panel.classList.contains('open')) { closePanel(); return true; }
  if (searchMode) { searchMode = false; $('#searchRow').classList.add('hidden'); loadFeed(); return true; }
  return false;
};
function showView(v) {
  curView = v; hlBtn.classList.add('hidden');
  document.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.view === v));
  if (v === 'reader') renderReader(); else if (v === 'web') renderWeb(); else renderComments();
}

/* ---- preview ---- */
function renderWeb() {
  if (!curStory.url) { panelBody.innerHTML = '<div class="center-note">Text post — open <b>Comments</b>.</div>'; return; }
  panelBody.innerHTML =
    '<div class="preview-wrap">' +
      '<div class="preview-hint">Live page. Blank? The site blocks embedding — tap <button class="linklike" onclick="showView(\'reader\')">Reader</button>.</div>' +
      '<div class="preview-stage"><div class="spinner" id="pvSpin"></div>' +
      '<iframe class="reading-frame" id="pvFrame" src="' + encodeURI(curStory.url) + '" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-popups allow-forms"></iframe></div>' +
    '</div>';
  const fr = $('#pvFrame'), sp = $('#pvSpin');
  if (fr) fr.onload = () => { if (sp) sp.style.display = 'none'; };
  setTimeout(() => { if (sp) sp.style.display = 'none'; }, 6000);
}

/* ---- reader ---- */
async function renderReader() {
  if (!curStory.url) { panelBody.innerHTML = '<div class="center-note">Text post — open <b>Comments</b>.</div>'; return; }
  if (cache.reader.html) { panelBody.innerHTML = cache.reader.html; afterReader(); return; }
  panelBody.innerHTML = '<div class="spinner"></div><div class="center-note">Fetching &amp; parsing article…</div>';
  try {
    const raw = await nativeGet(curStory.url);
    const doc = new DOMParser().parseFromString(raw, 'text/html');
    const base = doc.createElement('base'); base.href = curStory.url; doc.head && doc.head.prepend(base);
    const art = new Readability(doc).parse();
    if (!art || !art.content || art.textContent.trim().length < 200) throw new Error('unreadable');
    cache.reader.text = art.textContent;
    const mins = Math.max(1, Math.round((art.textContent.split(/\s+/).length) / 220));
    cache.reader.mins = mins;
    cache.reader.html = '<article class="article"><h1>' + esc(art.title || curStory.title) + '</h1>' + art.content + '</article>';
    panelBody.innerHTML = cache.reader.html; afterReader();
  } catch (e) {
    panelBody.innerHTML = '<div class="center-note">Reader could not parse this page.<br><br><button class="btn-primary" onclick="showView(\'web\')">Open live Preview →</button></div>';
  }
}
function afterReader() {
  panelBody.scrollTop = 0;
  const rtChip = document.createElement('span'); rtChip.className = 'pm-chip rt';
  rtChip.textContent = '⏱ ' + (cache.reader.mins || 1) + ' min read';
  const chips = panelMeta.querySelector('.pm-chips'); if (chips && !chips.querySelector('.rt')) chips.appendChild(rtChip);
  const art = panelBody.querySelector('.article');
  if (art) { applyHighlights(art, curStory.id); typeset(art); }
}

/* ---- comments ---- */
let cmtCount = 0;
async function renderComments() {
  panelBody.innerHTML = '<div class="spinner"></div>'; cmtCount = 0;
  const kids = curStory.kids || [];
  let html = '';
  if (curStory.text) html += '<div class="article" style="font-size:16px;margin-bottom:16px">' + curStory.text + '</div>';
  if (!kids.length) { panelBody.innerHTML = html || '<div class="center-note">No comments yet.</div>'; typeset(panelBody); return; }
  const wrap = document.createElement('div');
  if (html) { const t = document.createElement('div'); t.innerHTML = html; wrap.appendChild(t); }
  await renderKids(kids.slice(0, 30), wrap, 0);
  panelBody.innerHTML = ''; panelBody.appendChild(wrap); panelBody.scrollTop = 0; typeset(panelBody);
}
async function renderKids(kids, container, depth) {
  const items = await Promise.all(kids.map(getItem));
  for (const c of items) {
    if (!c || c.deleted || c.dead || !c.text) continue;
    if (cmtCount > 120) break; cmtCount++;
    const el = document.createElement('div'); el.className = 'cmt';
    el.innerHTML =
      '<div class="cmt-head"><span class="who">' + esc(c.by || '') + '</span><span>' + ago(c.time || 0) + '</span>' +
      (c.kids && c.kids.length ? '<button class="collapse">[' + c.kids.length + ' ▾]</button>' : '') + '</div>' +
      '<div class="cmt-body">' + (c.text || '') + '</div>';
    const kidsWrap = document.createElement('div'); kidsWrap.className = 'cmt-kids'; el.appendChild(kidsWrap);
    container.appendChild(el);
    const btn = el.querySelector('.collapse');
    if (btn && depth < 4) {
      let open = false;
      btn.onclick = async (ev) => {
        ev.stopPropagation();
        if (open) { kidsWrap.innerHTML = ''; open = false; btn.textContent = '[' + c.kids.length + ' ▾]'; return; }
        open = true; btn.textContent = '[…]';
        await renderKids(c.kids.slice(0, 12), kidsWrap, depth + 1); typeset(kidsWrap);
        btn.textContent = '[' + c.kids.length + ' ▴]';
      };
    }
  }
}

/* ============ highlights ============ */
function applyHighlights(root, storyId) {
  highlights.filter(h => h.storyId === storyId).forEach(h => wrapText(root, h.text));
}
function wrapText(root, text) {
  const needle = text.trim(); if (needle.length < 4) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
  let node;
  while ((node = walker.nextNode())) {
    const idx = node.nodeValue.indexOf(needle);
    if (idx >= 0 && node.parentNode && node.parentNode.nodeName !== 'MARK') {
      const range = document.createRange();
      range.setStart(node, idx); range.setEnd(node, idx + needle.length);
      const mark = document.createElement('mark'); mark.className = 'hl';
      try { range.surroundContents(mark); } catch (e) {}
      return;
    }
  }
}
function onSelection() {
  if (!panel.classList.contains('open') || curView !== 'reader') { hlBtn.classList.add('hidden'); return; }
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) { hlBtn.classList.add('hidden'); return; }
  const txt = sel.toString().trim();
  if (txt.length < 6 || txt.length > 400 || !panelBody.contains(sel.anchorNode)) { hlBtn.classList.add('hidden'); return; }
  const r = sel.getRangeAt(0).getBoundingClientRect();
  hlBtn.style.left = Math.min(window.innerWidth - 70, Math.max(70, r.left + r.width / 2)) + 'px';
  hlBtn.style.top = (r.top - 8) + 'px';
  hlBtn.classList.remove('hidden');
}
hlBtn.onclick = () => {
  const sel = window.getSelection(); if (!sel || !sel.rangeCount) return;
  const txt = sel.toString().trim(); if (!txt) return;
  highlights.unshift({ id: 'h' + Date.now(), storyId: curStory.id, storyTitle: curStory.title, url: curStory.url, text: txt, ts: Date.now() });
  store.set('highlights', highlights);
  const art = panelBody.querySelector('.article'); if (art) wrapText(art, txt);
  track('highlight', { id: curStory.id, dom: curStory.url ? domainOf(curStory.url) : '', title: curStory.title });
  sel.removeAllRanges(); hlBtn.classList.add('hidden'); toast('✨ Highlighted & saved');
};
document.addEventListener('selectionchange', () => { clearTimeout(onSelection._t); onSelection._t = setTimeout(onSelection, 220); });

/* ============ summarizer (local extractive) ============ */
const STOP = new Set(("a an the of to in on and or but for nor so yet at by from with as is are was were be been being this that these those it its i you he she we they them his her their our your my me not no do does did have has had will would can could should may might must about into over after before than then there here what which who whom whose when where why how all any both each few more most other some such only own same too very s t just don now").split(' '));
function toSentences(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  const parts = clean.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]{25,}$/g) || [];
  return parts.map(s => s.trim()).filter(s => { const w = s.split(' ').length; return w >= 6 && w <= 60 && s.length < 400; });
}
function summarize(text, k) {
  const sents = toSentences(text); if (sents.length <= k) return sents;
  const freq = {}; const words = s => s.toLowerCase().match(/[a-z0-9']+/g) || [];
  sents.forEach(s => words(s).forEach(w => { if (!STOP.has(w) && w.length > 2) freq[w] = (freq[w] || 0) + 1; }));
  let max = 1; for (const w in freq) if (freq[w] > max) max = freq[w];
  return sents.map((s, i) => { const ws = words(s); let sc = 0; ws.forEach(w => { if (freq[w]) sc += freq[w] / max; }); sc /= Math.sqrt(ws.length || 1); if (i < 3) sc *= 1.12; return { s, i, sc }; })
    .sort((a, b) => b.sc - a.sc).slice(0, k).sort((a, b) => a.i - b.i).map(x => x.s);
}
async function doSummary() {
  if (!curStory) return; const btn = $('#panelSummary'); btn.classList.add('spin');
  track('summarize', { id: curStory.id, dom: curStory.url ? domainOf(curStory.url) : '', title: curStory.title });
  try {
    let text = '', label = '', src = '';
    if (curView === 'comments' || !curStory.url) {
      const kids = (curStory.kids || []).slice(0, 40);
      const items = await Promise.all(kids.map(getItem));
      text = items.filter(c => c && c.text).map(c => stripHtml(c.text)).join(' ');
      label = 'Discussion summary'; src = 'From top ' + kids.length + ' threads · on-device extractive';
      if (curView !== 'comments') showView('comments');
    } else {
      if (!cache.reader.text) await renderReader();
      text = cache.reader.text || ''; label = 'Article summary'; src = 'On-device: Readability + TextRank-lite';
    }
    if (!text || text.length < 200) { toast('Not enough text to summarize'); return; }
    const bullets = summarize(text, 5);
    const box = document.createElement('div'); box.className = 'summary';
    box.innerHTML = '<h4>✨ ' + label + '</h4><ul>' + bullets.map(b => '<li>' + esc(b) + '</li>').join('') + '</ul><div class="src">' + esc(src) + '</div>';
    const ex = panelBody.querySelector('.summary'); if (ex) ex.remove();
    panelBody.insertBefore(box, panelBody.firstChild); typeset(box); panelBody.scrollTop = 0;
  } catch (e) { toast('Summary failed'); } finally { btn.classList.remove('spin'); }
}

/* ============ search (Algolia) ============ */
async function runSearch(q) {
  q = q.trim(); if (!q) return;
  searchMode = true; buildTabs();
  feedEl.className = 'feed searching'; feedEl.innerHTML = '<div class="spinner"></div>';
  stopPoll(); newPill.classList.add('hidden');
  let data;
  try { data = await apiGet(ALGOLIA + encodeURIComponent(q)); }
  catch (e) { feedEl.innerHTML = '<div class="center-note">Search failed.</div>'; return; }
  const hits = (data.hits || []).map(h => ({ id: +h.objectID, title: h.title, url: h.url, by: h.author, time: h.created_at_i, score: h.points, descendants: h.num_comments }));
  feedEl.innerHTML = '<div class="section-label">' + hits.length + ' results for “' + esc(q) + '”</div>';
  if (!hits.length) { feedEl.insertAdjacentHTML('beforeend', '<div class="center-note">No results.</div>'); return; }
  hits.forEach((it, i) => feedEl.appendChild(renderCard(it, i + 1)));
  typeset(feedEl);
}

/* ============ modal ============ */
function openModal(title, text) { $('#modalTitle').textContent = title; $('#modalText').value = text; $('#modal').classList.remove('hidden'); }
function closeModal() { $('#modal').classList.add('hidden'); }
$('#modalClose').onclick = closeModal;
$('#modalCopy').onclick = () => {
  const ta = $('#modalText'); ta.select();
  if (navigator.clipboard) navigator.clipboard.writeText(ta.value).then(() => toast('Copied')).catch(() => toast('Select & copy'));
  else { try { document.execCommand('copy'); toast('Copied'); } catch (e) { toast('Select & copy'); } }
};

/* ============ wire up ============ */
document.querySelectorAll('.seg-btn').forEach(b => b.onclick = () => showView(b.dataset.view));
$('#panelBack').onclick = closePanel;
$('#panelSummary').onclick = doSummary;
$('#panelSave').onclick = () => { if (curStory) { toggleSave(curStory); } };
$('#refreshBtn').onclick = function () { this.classList.add('spin'); loadFeed().finally(() => setTimeout(() => this.classList.remove('spin'), 400)); };
$('#searchBtn').onclick = () => { const r = $('#searchRow'); r.classList.toggle('hidden'); if (!r.classList.contains('hidden')) $('#searchInput').focus(); };
$('#searchClose').onclick = () => { $('#searchRow').classList.add('hidden'); if (searchMode) { searchMode = false; loadFeed(); } };
$('#searchInput').addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(e.target.value); });

loadFeed();
