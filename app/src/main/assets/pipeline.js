'use strict';
/* ================================================================
   On-device behavioral ML pipeline
   telemetry -> BST feature store -> train (implicit-feedback
   log-odds) -> score candidate pool -> persist ranked "Discover".
   Runs on a schedule (native Handler) + on launch.
   Depends on app.js globals: store, apiGet, HN, getItem, domainOf,
   tokens, isSaved, feed, renderDiscover.
   ================================================================ */
window.HNK = window.HNK || {};
(function () {
  /* ---------- Binary Search Tree feature store ---------- */
  function FNode(k) { this.k = k; this.v = { imp: 0, open: 0, dwell: 0, save: 0, hl: 0, sum: 0, last: 0 }; this.l = null; this.r = null; }
  function BST() { this.root = null; this.size = 0; this.height = 0; }
  BST.prototype.upsert = function (k, fn) {
    let n = this.root, p = null, d = 0, depth = 0;
    while (n) { p = n; d = k < n.k ? -1 : k > n.k ? 1 : 0; if (d === 0) { fn(n.v); return n; } n = d < 0 ? n.l : n.r; depth++; }
    const node = new FNode(k); fn(node.v); this.size++;
    if (depth + 1 > this.height) this.height = depth + 1;
    if (!p) this.root = node; else if (d < 0) p.l = node; else p.r = node;
    return node;
  };
  BST.prototype.find = function (k) { let n = this.root; while (n) { const d = k < n.k ? -1 : k > n.k ? 1 : 0; if (d === 0) return n; n = d < 0 ? n.l : n.r; } return null; };
  BST.prototype.inorder = function (cb) { (function rec(n) { if (!n) return; rec(n.l); cb(n); rec(n.r); })(this.root); };
  HNK.BST = BST;

  /* ---------- native shared-state bridge (for background job) ---------- */
  function nativeSave(key, val) { try { if (window.Android && Android.saveState) Android.saveState(key, JSON.stringify(val)); } catch (e) {} }
  function nativeLoad(key) { try { if (window.Android && Android.loadState) { const s = Android.loadState(key); return s ? JSON.parse(s) : null; } } catch (e) {} return null; }
  HNK.mirror = nativeSave;
  HNK.nativeLoad = nativeLoad;
  // Newest of localStorage vs native (background job) copy.
  HNK.freshest = function (key) {
    const a = store.get(key, null), b = nativeLoad(key);
    if (a && b) return (b.at || 0) > (a.at || 0) ? b : a;
    return b || a;
  };

  /* ---------- telemetry event log (bounded) ---------- */
  const EV_CAP = 3000;
  let events = store.get('events', []);
  let flushT = null;
  HNK.track = function (type, p) {
    p = p || {};
    events.push({ t: type, id: p.id, dom: p.dom || '', ti: (p.title || '').slice(0, 120), ms: p.ms || 0, ts: Math.floor(Date.now() / 1000) });
    if (events.length > EV_CAP) events = events.slice(-EV_CAP);
    store.set('events', events);
    clearTimeout(flushT); flushT = setTimeout(() => nativeSave('events', events), 1500); // share with background job
  };
  HNK.eventCount = function () { return events.length; };

  /* ---------- "seen" set — never resurface in Discover ---------- */
  const SEEN_CAP = 6000;
  let seen = new Set(store.get('seen', []));
  // seed from event history so exclusion works on first run
  events.forEach(e => { if (e.id && (e.t === 'impression' || e.t === 'open' || e.t === 'dwell')) seen.add(e.id); });
  let seenFlushT = null;
  function flushSeen() { const arr = [...seen].slice(-SEEN_CAP); store.set('seen', arr); nativeSave('seen', arr); }
  HNK.markSeen = function (id) { if (id && !seen.has(id)) { seen.add(id); clearTimeout(seenFlushT); seenFlushT = setTimeout(flushSeen, 1500); } };
  HNK.isSeen = function (id) { return seen.has(id); };
  flushSeen(); // persist the history-seeded set so the background job excludes it too

  /* ---------- per-item explanation ("why am I seeing this?") ---------- */
  HNK.explain = function (it) {
    const w = HNK.freshest('modelw') || store.get('modelw', {}) || {};
    const out = [];
    if (it.url) { const k = 'dom:' + domainOf(it.url); if (w[k]) out.push({ k: '🌐 ' + domainOf(it.url), w: w[k] }); }
    tokens(it.title || '').forEach(t => { const k = 'kw:' + t; if (w[k]) out.push({ k: '# ' + t, w: w[k] }); });
    return out.filter(x => x.w > 0).sort((a, b) => b.w - a.w).slice(0, 4);
  };

  /* ---------- feature extraction ---------- */
  const HALFLIFE = 7 * 86400; // 7-day recency half-life
  function featsOf(ev) { const f = []; if (ev.dom) f.push('dom:' + ev.dom); tokens(ev.ti).forEach(t => f.push('kw:' + t)); return f; }

  function buildStore() {
    const bst = new BST(); const now = Date.now() / 1000;
    events.forEach(ev => {
      const decay = Math.pow(0.5, (now - ev.ts) / HALFLIFE);
      featsOf(ev).forEach(k => bst.upsert(k, v => {
        if (ev.t === 'impression') v.imp += decay;
        else if (ev.t === 'open') v.open += decay;
        else if (ev.t === 'dwell') v.dwell += (ev.ms / 1000) * decay;
        else if (ev.t === 'save') v.save += decay;
        else if (ev.t === 'highlight') v.hl += decay;
        else if (ev.t === 'summarize') v.sum += decay;
        if (ev.ts > v.last) v.last = ev.ts;
      }));
    });
    return bst;
  }

  /* ---------- train: per-feature log-odds relevance weight ---------- */
  function train(bst) {
    const weights = new Map();
    bst.inorder(n => {
      const v = n.v;
      const pos = v.open + 2 * v.save + 2.5 * v.hl + 1.5 * v.sum + Math.min(v.dwell / 30, 4); // dwell in 30s units, capped
      const neg = Math.max(0, v.imp - v.open); // shown but not opened
      const w = Math.log((pos + 0.5) / (neg + 0.5)); // smoothed log-odds
      weights.set(n.k, { w: w, pos: pos, neg: neg, imp: v.imp });
    });
    return weights;
  }
  function scoreStory(it, weights) {
    let s = 0;
    if (it.url) { const e = weights.get('dom:' + domainOf(it.url)); if (e) s += e.w; }
    tokens(it.title).forEach(t => { const e = weights.get('kw:' + t); if (e) s += e.w; });
    return s;
  }

  /* ---------- pipeline ---------- */
  HNK.pipeline = {
    lastRun: 0, running: false, model: null,
    async run(reason) {
      if (this.running) return this.model; this.running = true;
      try {
        const bst = buildStore();
        const weights = train(bst);
        this.model = { weights, at: Date.now(), size: bst.size, height: bst.height };

        // candidate pool from live HN
        let pool = [];
        try {
          const [t, b, n] = await Promise.all([apiGet(HN + 'topstories.json'), apiGet(HN + 'beststories.json'), apiGet(HN + 'newstories.json')]);
          pool = Array.from(new Set([...(t || []).slice(0, 150), ...(b || []).slice(0, 100), ...(n || []).slice(0, 80)]));
        } catch (e) {}
        if (pool.length && weights.size) {
          const items = (await Promise.all(pool.map(getItem))).filter(it => it && it.title && !isSaved(it.id) && !seen.has(it.id));
          const ranked = items.map(it => ({ id: it.id, sc: scoreStory(it, weights) }))
            .filter(x => x.sc > 0.05).sort((a, b) => b.sc - a.sc).slice(0, 40);
          const disc = { at: Date.now(), reason: reason || 'schedule', ids: ranked.map(r => r.id) };
          store.set('discover', disc); nativeSave('discover', disc);
        }

        // compact weight map (for per-item explanations, shared with background job)
        const wobj = {};
        [...weights.entries()].sort((a, b) => Math.abs(b[1].w) - Math.abs(a[1].w)).slice(0, 300).forEach(([k, v]) => { wobj[k] = Math.round(v.w * 1000) / 1000; });
        wobj.at = Date.now();
        store.set('modelw', wobj); nativeSave('modelw', wobj);

        // interpretable snapshot
        const top = [...weights.entries()].filter(e => isFinite(e[1].w) && e[1].w > 0)
          .sort((a, b) => b[1].w - a[1].w).slice(0, 8).map(e => ({ k: e[0], w: e[1].w }));
        const model = { at: Date.now(), size: bst.size, height: bst.height, events: events.length, top };
        store.set('model', model); nativeSave('model', model);

        this.lastRun = Date.now();
        if (typeof feed !== 'undefined' && feed && feed.key === 'discover' && typeof renderDiscover === 'function') renderDiscover();
      } finally { this.running = false; }
      return this.model;
    }
  };

  /* ---------- scheduling (backup to native Handler) ---------- */
  // Run shortly after launch if we have signal and the list is stale (>10 min).
  setTimeout(() => {
    const disc = store.get('discover', null);
    if (events.length >= 5 && (!disc || Date.now() - disc.at > 600000)) HNK.pipeline.run('launch');
  }, 15000);
  // Heartbeat while the app is open.
  setInterval(() => { if (document.visibilityState === 'visible' && events.length >= 5) HNK.pipeline.run('interval'); }, 600000);
})();
