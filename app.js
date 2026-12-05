/* Album Graph — discography ranking + chronological curve.
 * Data: MusicBrainz (public API, CORS) + Cover Art Archive.
 * No build step: deployable as-is on GitHub Pages. */
(() => {
  'use strict';

  const MB = 'https://musicbrainz.org/ws/2';
  const CAA = 'https://coverartarchive.org/release-group';
  const STORE_PREFIX = 'albumgraph:v1:';

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const el = {
    form: $('search-form'), input: $('band-input'), status: $('status'),
    picker: $('artist-picker'), select: $('artist-select'),
    fEp: $('f-ep'), fCompil: $('f-compil'), fLive: $('f-live'),
    workspace: $('workspace'), artistTitle: $('artist-title'), list: $('album-list'),
    reset: $('reset-btn'), addForm: $('add-form'), addDetails: $('add-details'),
    addTitle: $('add-title'), addYear: $('add-year'), addUrl: $('add-cover-url'), addFile: $('add-cover-file'),
    chart: $('chart'), tooltip: $('tooltip'), exportBtn: $('export-btn'),
  };

  // ---------- State ----------
  let candidates = [];
  const rawCache = new Map(); // mbid|filters -> raw release groups
  let state = null;           // { key, name, mbid, fetched:[], manual:[], removed:[], order:[] }
  let prevY = new Map();      // id -> previous y, for the animation
  let sortable = null;

  // ---------- Utils ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const norm = (s) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function setStatus(msg, isError = false) {
    el.status.textContent = msg;
    el.status.classList.toggle('error', isError);
  }

  let lastMbCall = 0;
  async function mbFetch(path) {
    // MusicBrainz allows ~1 request / second
    const wait = lastMbCall + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    lastMbCall = Date.now();
    const res = await fetch(`${MB}${path}${path.includes('?') ? '&' : '?'}fmt=json`, { headers: { Accept: 'application/json' } });
    if (res.status === 503) { await sleep(1500); return mbFetch(path); }
    if (!res.ok) throw new Error(`MusicBrainz HTTP ${res.status}`);
    return res.json();
  }

  // ---------- Persistence ----------
  const load = (key) => { try { return JSON.parse(localStorage.getItem(STORE_PREFIX + key)); } catch { return null; } };
  function save() {
    if (!state) return;
    const { key, name, mbid, manual, removed, order } = state;
    try { localStorage.setItem(STORE_PREFIX + key, JSON.stringify({ name, mbid, manual, removed, order })); }
    catch (e) { setStatus('Local storage is full: the ranking will not be saved (image too large?).', true); }
  }

  // ---------- Search ----------
  async function searchArtist(name) {
    setStatus(`Searching for “${name}”…`);
    el.picker.hidden = true;
    const data = await mbFetch(`/artist?query=${encodeURIComponent(`artist:"${name}"`)}&limit=10`);
    candidates = (data.artists || []).filter((a) => a.score >= 50);
    if (!candidates.length) {
      setStatus(`No public data found for “${name}”. Add albums manually below.`);
      openArtist({ key: `manual:${norm(name)}`, name, mbid: null });
      el.addDetails.open = true;
      return;
    }
    el.select.innerHTML = candidates.map((a, i) => {
      const extra = [a.disambiguation, a.country, a['life-span']?.begin?.slice(0, 4)].filter(Boolean).join(' · ');
      return `<option value="${i}">${esc(a.name)}${extra ? ` — ${esc(extra)}` : ''}</option>`;
    }).join('');
    el.picker.hidden = candidates.length < 2;
    await pickCandidate(0);
  }

  async function pickCandidate(i) {
    const a = candidates[i];
    await openArtist({ key: `mb:${a.id}`, name: a.name, mbid: a.id });
  }

  // Secondary types known to MusicBrainz; the ones not enabled by the filters are excluded server side.
  const SECONDARY_TYPES = ['compilation', 'live', 'soundtrack', 'spokenword', 'interview', 'audiobook',
    'audio drama', 'remix', 'dj-mix', 'mixtape/street', 'demo', 'field recording'];
  const SEARCH_MAX = 500; // the search API refuses offset + limit > 500

  /** Lucene query for official releases matching the current filters. */
  function officialQuery(mbid) {
    const primaries = ['primarytype:album', ...(el.fEp.checked ? ['primarytype:ep'] : [])];
    const allowed = new Set([...(el.fCompil.checked ? ['compilation'] : []), ...(el.fLive.checked ? ['live'] : [])]);
    const excluded = allowed.size
      ? SECONDARY_TYPES.filter((t) => !allowed.has(t)).map((t) => `NOT secondarytype:"${t}"`)
      : ['NOT secondarytype:*'];
    return [`arid:${mbid}`, `(${primaries.join(' OR ')})`, 'status:official', ...excluded].join(' AND ');
  }

  async function fetchReleaseGroups(mbid) {
    const cacheKey = `${mbid}|${el.fEp.checked}|${el.fCompil.checked}|${el.fLive.checked}`;
    if (rawCache.has(cacheKey)) return rawCache.get(cacheKey);
    // 1) Search API, filtered server side: official releases with only the enabled types.
    //    Usually a single request (e.g. Metallica studio albums = 12 results).
    const q = encodeURIComponent(officialQuery(mbid));
    const searchAt = (off) => `/release-group?query=${q}&limit=100&offset=${off}`;
    setStatus('Loading discography…');
    const first = await mbFetch(searchAt(0));
    let all;
    if (first.count > SEARCH_MAX) {
      // 2) Too many results for the search API (e.g. live albums enabled for a prolific band):
      //    browse API, no 500 cap; types are then filtered client side.
      all = await browse(mbid, 'website-default');
    } else if (first.count > 0) {
      all = first['release-groups'] || [];
      if (first.count > all.length) all.push(...await pagedFetch(searchAt, 'count', all.length));
    } else {
      // 3) Fallback: all of the artist's release groups if nothing official is listed
      all = await browse(mbid, 'all');
    }
    rawCache.set(cacheKey, all);
    return all;
  }

  const browse = (mbid, status) => pagedFetch((off) =>
    `/release-group?artist=${mbid}&type=album|ep&release-group-status=${status}&limit=100&offset=${off}`, 'release-group-count');

  async function pagedFetch(pathAt, countKey, startOffset = 0) {
    const all = [];
    let offset = startOffset, total = Infinity;
    while (offset < total && offset < 1000) {
      setStatus(`Loading discography… (${all.length}${Number.isFinite(total) ? `/${total}` : ''})`);
      const d = await mbFetch(pathAt(offset));
      total = d[countKey] ?? 0;
      const page = d['release-groups'] || [];
      all.push(...page);
      if (!page.length) break;
      offset += page.length;
    }
    return all;
  }

  function filterReleaseGroups(raw) {
    const allowedSecondary = new Set();
    if (el.fCompil.checked) allowedSecondary.add('Compilation');
    if (el.fLive.checked) allowedSecondary.add('Live');
    const primaries = new Set(['Album']);
    if (el.fEp.checked) primaries.add('EP');

    const kept = raw.filter((rg) =>
      primaries.has(rg['primary-type']) &&
      rg['first-release-date'] &&
      (rg['secondary-types'] || []).every((t) => allowedSecondary.has(t)));

    // dedupe by title: keep the earliest release
    const byTitle = new Map();
    for (const rg of kept) {
      const k = norm(rg.title);
      const cur = byTitle.get(k);
      if (!cur || rg['first-release-date'] < cur['first-release-date']) byTitle.set(k, rg);
    }
    return [...byTitle.values()].map((rg) => ({
      id: rg.id,
      title: rg.title,
      date: rg['first-release-date'],
      year: Number(rg['first-release-date'].slice(0, 4)),
      cover: `${CAA}/${rg.id}/front-250`,
      type: [rg['primary-type'], ...(rg['secondary-types'] || [])].join(' · '),
    }));
  }

  async function openArtist({ key, name, mbid }) {
    const saved = load(key) || {};
    state = {
      key, name, mbid,
      fetched: [],
      manual: saved.manual || [],
      removed: saved.removed || [],
      order: saved.order || [],
    };
    prevY = new Map();
    el.workspace.hidden = false;
    el.artistTitle.textContent = name;
    if (mbid) {
      try {
        state.fetched = filterReleaseGroups(await fetchReleaseGroups(mbid));
      } catch (e) {
        setStatus(`MusicBrainz error: ${e.message}. You can add albums manually.`, true);
      }
    }
    syncOrder();
    render();
    const n = albums().length;
    if (mbid && !el.status.classList.contains('error')) {
      setStatus(n
        ? `${n} release${n > 1 ? 's' : ''} for ${name}. Something missing? Add it at the bottom of the list.`
        : `No releases found for ${name} with these filters. Add albums manually or broaden the filters.`);
    }
    if (!n) el.addDetails.open = true;
  }

  // ---------- Model ----------
  function albums() {
    const removed = new Set(state.removed);
    return [...state.fetched.filter((a) => !removed.has(a.id)), ...state.manual];
  }
  const chrono = (a, b) => (a.date || String(a.year)).localeCompare(b.date || String(b.year)) || a.title.localeCompare(b.title);

  /** Keeps the saved order, appends new albums at the end (chronologically). */
  function syncOrder() {
    const list = albums();
    const ids = new Set(list.map((a) => a.id));
    const order = state.order.filter((id) => ids.has(id));
    const seen = new Set(order);
    list.filter((a) => !seen.has(a.id)).sort(chrono).forEach((a) => order.push(a.id));
    state.order = order;
  }

  function ranked() {
    const map = new Map(albums().map((a) => [a.id, a]));
    return state.order.map((id) => map.get(id)).filter(Boolean);
  }

  // ---------- Sortable list ----------
  function coverImg(a, size) {
    if (!a.cover) return `<div class="noimg" aria-hidden="true">♪</div>`;
    return `<img src="${esc(a.cover)}" alt="" width="${size}" height="${size}" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'noimg',textContent:'♪'}))">`;
  }

  function renderList() {
    const items = ranked();
    el.list.innerHTML = items.map((a, i) => `
      <li class="album" data-id="${esc(a.id)}">
        <span class="rank">${i + 1}</span>
        ${coverImg(a, 40)}
        <div class="meta">
          <div class="title" title="${esc(a.title)}">${esc(a.title)}</div>
          <div class="year">${a.year}${a.manual ? '<span class="manual">added</span>' : ''}</div>
        </div>
        <button type="button" class="remove" title="Remove from list" aria-label="Remove ${esc(a.title)}">×</button>
      </li>`).join('');

    if (!sortable && window.Sortable) {
      sortable = Sortable.create(el.list, {
        animation: 160,
        filter: '.remove',
        preventOnFilter: false,
        onEnd() {
          state.order = [...el.list.children].map((li) => li.dataset.id);
          save();
          render();
        },
      });
    }
  }

  el.list.addEventListener('click', (e) => {
    const btn = e.target.closest('.remove');
    if (!btn) return;
    const id = btn.closest('.album').dataset.id;
    if (state.manual.some((a) => a.id === id)) state.manual = state.manual.filter((a) => a.id !== id);
    else state.removed.push(id);
    syncOrder(); save(); render();
  });

  // ---------- Chart ----------
  const SVGNS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, attrs = {}, parent) {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (parent) parent.appendChild(n);
    return n;
  }

  /** Monotone curve (Fritsch–Carlson): never overshoots the points, so it stays in bounds. */
  function monotonePath(pts) {
    const n = pts.length;
    if (n === 0) return '';
    if (n === 1) return `M${pts[0][0]},${pts[0][1]}`;
    const dx = [], dy = [], m = [];
    for (let i = 0; i < n - 1; i++) { dx[i] = pts[i + 1][0] - pts[i][0]; dy[i] = pts[i + 1][1] - pts[i][1]; m[i] = dy[i] / dx[i]; }
    const t = [m[0]];
    for (let i = 1; i < n - 1; i++) t[i] = m[i - 1] * m[i] <= 0 ? 0 : (m[i - 1] + m[i]) / 2;
    t[n - 1] = m[n - 2];
    for (let i = 0; i < n - 1; i++) {
      if (m[i] === 0) { t[i] = 0; t[i + 1] = 0; continue; }
      const a = t[i] / m[i], b = t[i + 1] / m[i], s = a * a + b * b;
      if (s > 9) { const k = 3 / Math.sqrt(s); t[i] = k * a * m[i]; t[i + 1] = k * b * m[i]; }
    }
    let d = `M${pts[0][0]},${pts[0][1]}`;
    for (let i = 0; i < n - 1; i++) {
      const h = dx[i] / 3;
      d += `C${pts[i][0] + h},${pts[i][1] + t[i] * h} ${pts[i + 1][0] - h},${pts[i + 1][1] - t[i + 1] * h} ${pts[i + 1][0]},${pts[i + 1][1]}`;
    }
    return d;
  }

  function cssVar(name) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

  let animFrame = 0;
  function renderChart() {
    cancelAnimationFrame(animFrame);
    const rankedList = ranked();
    const N = rankedList.length;
    el.chart.innerHTML = '';
    if (!N) { el.chart.innerHTML = '<p class="empty">No albums to display.</p>'; return; }

    const rankOf = new Map(rankedList.map((a, i) => [a.id, i + 1]));
    const timeline = [...rankedList].sort(chrono);

    const C = {
      surface: cssVar('--surface'), text: cssVar('--text'), text2: cssVar('--text-2'),
      grid: cssVar('--grid'), accent: cssVar('--accent'),
    };

    // Geometry: FIXED horizontal spacing between releases, regardless of years.
    // The step adapts to the available width; below DENSE_STEP we switch to compact mode
    // (smaller covers, diagonal labels). Below MIN_STEP, horizontal scrolling.
    const MIN_STEP = 30, DENSE_STEP = 104, LABEL_LEN = 170;
    const avail = Math.max(el.chart.clientWidth, 320);
    const padT = 48, padR = 72;
    const fitStep = (padL) => (N > 1 ? (avail - padL - padR) / (N - 1) : 0);
    const dense = N > 1 && fitStep(84) < DENSE_STEP;
    const padL = dense ? 136 : 84;
    const step = N > 1 ? Math.max(MIN_STEP, fitStep(padL)) : 0;
    const width = N > 1 ? padL + padR + step * (N - 1) : avail;
    const cover = dense ? Math.max(24, Math.min(64, Math.floor(step - 6))) : 64;
    const plotH = Math.max(220, Math.min(380, 30 * N));
    const axisY = padT + plotH + 24;
    const labelsH = dense ? Math.ceil(LABEL_LEN * Math.SQRT1_2) + 16 : 46;
    const height = axisY + 14 + cover + labelsH;
    const xOf = (i) => (N > 1 ? padL + i * step : width / 2);
    const yOf = (rank) => (N > 1 ? padT + ((rank - 1) / (N - 1)) * plotH : padT + plotH / 2);
    const labelW = dense ? LABEL_LEN : Math.min(2 * padR - 8, Math.max(80, (N > 1 ? step : 200) - 12));

    const svg = svgEl('svg', { width, height, viewBox: `0 0 ${width} ${height}`, role: 'img',
      'aria-label': `${state.name} albums ranking in chronological order`,
      'font-family': 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif' });

    // Title (useful for the export)
    const ttl = svgEl('text', { x: 16, y: 22, fill: C.text, 'font-size': 15, 'font-weight': 700 }, svg);
    ttl.textContent = `${state.name} — my ranking`;

    // Horizontal grid (one line per rank, thinned out when there are many albums)
    const g = svgEl('g', {}, svg);
    const every = N <= 15 ? 1 : Math.ceil(N / 12);
    for (let r = 1; r <= N; r++) {
      if ((r - 1) % every !== 0 && r !== N) continue;
      svgEl('line', { x1: padL - 24, x2: width - padR + 24, y1: yOf(r), y2: yOf(r), stroke: C.grid }, g);
      const lbl = svgEl('text', { x: padL - 34, y: yOf(r) + 4, 'text-anchor': 'end', fill: C.text2, 'font-size': 12 }, g);
      lbl.textContent = `#${r}`;
    }

    // Curve + area
    const area = svgEl('path', { fill: C.accent, 'fill-opacity': 0.12 }, svg);
    const curve = svgEl('path', { fill: 'none', stroke: C.accent, 'stroke-width': 2.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);

    // Columns: guide, dot, cover, title, year, hover area
    const dots = [];
    const labels = [];
    const defs = svgEl('defs', {}, svg);
    timeline.forEach((a, i) => {
      const x = xOf(i);
      const col = svgEl('g', { class: 'col' }, svg);
      svgEl('line', { class: 'guide', x1: x, x2: x, y1: padT - 8, y2: axisY, stroke: C.text2, 'stroke-dasharray': '2 3' }, col);
      const dot = svgEl('circle', { class: 'dot', cx: x, cy: yOf(rankOf.get(a.id)), r: dense ? 5 : 6, fill: C.accent, stroke: C.surface, 'stroke-width': 2 }, col);
      dots.push(dot);

      const cx = x - cover / 2, cy = axisY + 14;
      const clipId = `clip-${i}`;
      const cp = svgEl('clipPath', { id: clipId }, defs);
      svgEl('rect', { x: cx, y: cy, width: cover, height: cover, rx: 3 }, cp);
      const ph = svgEl('rect', { class: 'cover', x: cx, y: cy, width: cover, height: cover, rx: 3, fill: C.grid }, col);
      if (a.cover) ph.dataset.href = a.cover; // read by the PNG export
      if (a.cover) {
        const img = svgEl('image', { x: cx, y: cy, width: cover, height: cover, href: a.cover, 'clip-path': `url(#${clipId})`, preserveAspectRatio: 'xMidYMid slice' }, col);
        img.addEventListener('error', () => img.remove());
      }
      svgEl('title', {}, col).textContent = `${a.title} (${a.year})`;
      if (dense) {
        // diagonal label: “year · title”, slanting down to the left
        const ly = cy + cover + 12;
        const t = svgEl('text', { x: x + 4, y: ly, 'text-anchor': 'end', 'dominant-baseline': 'hanging',
          transform: `rotate(-45 ${x + 4} ${ly})`, fill: C.text, 'font-size': 12 }, col);
        svgEl('tspan', { fill: C.text2 }, t).textContent = `${a.year} · `;
        const tt = svgEl('tspan', { 'font-weight': 600 }, t);
        tt.textContent = a.title;
        labels.push([t, tt]);
      } else {
        const t = svgEl('text', { x, y: cy + cover + 18, 'text-anchor': 'middle', fill: C.text, 'font-size': 12, 'font-weight': 600 }, col);
        t.textContent = a.title;
        labels.push([t, t]);
        const yr = svgEl('text', { x, y: cy + cover + 34, 'text-anchor': 'middle', fill: C.text2, 'font-size': 12 }, col);
        yr.textContent = a.year;
      }

      const hit = svgEl('rect', { class: 'hit', x: x - (N > 1 ? step / 2 : 60), y: padT - 20, width: N > 1 ? step : 120, height: height - padT + 20, fill: 'transparent' }, col);
      hit.addEventListener('pointerenter', () => { col.classList.add('active'); showTip(a, rankOf.get(a.id), N, x, yOf(rankOf.get(a.id))); });
      hit.addEventListener('pointerleave', () => { col.classList.remove('active'); el.tooltip.hidden = true; });
    });

    el.chart.appendChild(svg);

    // Truncate titles that are too long for the available space
    labels.forEach(([t, node]) => {
      let s = node.firstChild.nodeValue;
      while (s.length > 1 && t.getComputedTextLength() > labelW) { s = s.slice(0, -1); node.firstChild.nodeValue = s.trimEnd() + '…'; }
    });

    // Animate dots to their new rank
    const target = timeline.map((a) => yOf(rankOf.get(a.id)));
    const from = timeline.map((a, i) => prevY.get(a.id) ?? target[i]);
    const baseY = padT + plotH;
    const draw = (ys) => {
      const pts = ys.map((y, i) => [xOf(i), y]);
      const d = monotonePath(pts);
      curve.setAttribute('d', d);
      area.setAttribute('d', N > 1 ? `${d}L${pts[N - 1][0]},${baseY}L${pts[0][0]},${baseY}Z` : '');
      ys.forEach((y, i) => dots[i].setAttribute('cy', y));
    };
    const t0 = performance.now(), dur = 320;
    const tick = (now) => {
      const p = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - p, 3);
      draw(from.map((f, i) => f + (target[i] - f) * e));
      if (p < 1) animFrame = requestAnimationFrame(tick);
    };
    if (from.some((f, i) => f !== target[i])) animFrame = requestAnimationFrame(tick); else draw(target);
    prevY = new Map(timeline.map((a, i) => [a.id, target[i]]));
  }

  function showTip(a, rank, N, x, y) {
    const tip = el.tooltip;
    tip.innerHTML = `${a.cover ? `<img src="${esc(a.cover)}" alt="">` : ''}
      <div><strong>${esc(a.title)}</strong><span>${a.year}${a.type ? ` · ${esc(a.type)}` : ''}</span><br>
      <span>Rank ${rank} / ${N}</span></div>`;
    tip.hidden = false;
    const panel = el.chart.parentElement.getBoundingClientRect();
    const chartBox = el.chart.getBoundingClientRect();
    let left = chartBox.left - panel.left + x - el.chart.scrollLeft + 14;
    const top = chartBox.top - panel.top + y - tip.offsetHeight / 2;
    if (left + tip.offsetWidth > panel.width - 8) left -= tip.offsetWidth + 28;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  function render() {
    renderList();
    renderChart();
  }

  // ---------- Manual add ----------
  function fileToDataUrl(file, max = 250) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const s = Math.min(1, max / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(img.src);
        resolve(c.toDataURL('image/jpeg', 0.85));
      };
      img.onerror = reject;
      img.src = URL.createObjectURL(file);
    });
  }

  el.addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = el.addTitle.value.trim();
    const year = Number(el.addYear.value);
    if (!title || !year) return;
    let cover = el.addUrl.value.trim() || null;
    if (el.addFile.files[0]) {
      try { cover = await fileToDataUrl(el.addFile.files[0]); } catch { setStatus('Could not read the image.', true); }
    }
    state.manual.push({ id: `manual-${Date.now()}`, title, year, date: String(year), cover, manual: true, type: 'Manual entry' });
    syncOrder(); save(); render();
    el.addForm.reset();
    setStatus(`“${title}” added at the bottom of the ranking.`);
  });

  // ---------- Export PNG ----------
  // Covers are NOT embedded in the SVG: Safari often draws an SVG-as-image before its nested
  // <image>s are decoded, so random covers went missing. Instead the SVG (without covers) is
  // drawn first, then each cover is fetched (with retries) and drawn directly on the canvas.
  const coverCache = new Map(); // url -> Promise<HTMLImageElement>

  async function fetchBlob(url) {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // after a failure, bypass the HTTP cache (it may hold a copy cached without CORS headers)
        const res = await fetch(url, { mode: 'cors', cache: attempt ? 'reload' : 'default' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.blob();
      } catch (e) { lastErr = e; await sleep(400 * (attempt + 1)); }
    }
    throw lastErr;
  }

  function loadCover(url) {
    if (!coverCache.has(url)) {
      const p = fetchBlob(url).then((blob) => new Promise((resolve, reject) => {
        const img = new Image();
        const objUrl = URL.createObjectURL(blob);
        img.onload = () => (img.decode ? img.decode().catch(() => {}) : Promise.resolve()).then(() => resolve(img));
        img.onerror = () => { URL.revokeObjectURL(objUrl); reject(new Error('decode')); };
        img.src = objUrl;
      }));
      p.catch(() => coverCache.delete(url)); // allow a retry on the next export
      coverCache.set(url, p);
    }
    return coverCache.get(url);
  }

  /** Runs async tasks with limited concurrency (avoids being throttled by archive.org). */
  async function pool(items, limit, fn) {
    let i = 0;
    const worker = async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  }

  function drawCover(ctx, img, x, y, size) {
    // equivalent of preserveAspectRatio="xMidYMid slice" + rounded corners
    const s = Math.min(img.naturalWidth, img.naturalHeight);
    const sx = (img.naturalWidth - s) / 2, sy = (img.naturalHeight - s) / 2;
    ctx.save();
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, size, size, 3); else ctx.rect(x, y, size, size);
    ctx.clip();
    ctx.drawImage(img, sx, sy, s, s, x, y, size, size);
    ctx.restore();
  }

  function loadSvgImage(svgNode) {
    const xml = new XMLSerializer().serializeToString(svgNode);
    const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml;charset=utf-8' }));
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('svg'));
      img.src = url;
    }).finally(() => setTimeout(() => URL.revokeObjectURL(url), 1000));
  }

  const canvasToBlob = (canvas) => new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob'))), 'image/png'));

  /** Blob URL + anchor attached to the DOM: data: URLs and detached anchors are unreliable in Safari. */
  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = Object.assign(document.createElement('a'), { href: url, download: filename, rel: 'noopener' });
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // fallback link if the browser blocked the automatic download
    setStatus('PNG exported. Download didn’t start? ');
    const link = Object.assign(document.createElement('a'), { href: url, download: filename, textContent: 'Click here to save it.' });
    el.status.appendChild(link);
    setTimeout(() => { URL.revokeObjectURL(url); link.remove(); }, 120000);
  }

  el.exportBtn.addEventListener('click', async () => {
    const svg = el.chart.querySelector('svg');
    if (!svg) return;
    el.exportBtn.disabled = true;
    setStatus('Preparing PNG…');
    try {
      const covers = [...svg.querySelectorAll('rect.cover[data-href]')].map((r) => ({
        href: r.dataset.href, x: +r.getAttribute('x'), y: +r.getAttribute('y'), size: +r.getAttribute('width'),
      }));
      const clone = svg.cloneNode(true);
      clone.querySelectorAll('.hit, .guide, image').forEach((n) => n.remove());
      clone.insertBefore(svgEl('rect', { width: '100%', height: '100%', fill: cssVar('--surface') }), clone.firstChild);
      clone.setAttribute('xmlns', SVGNS);

      const scale = 2, w = +svg.getAttribute('width'), h = +svg.getAttribute('height');
      const canvas = Object.assign(document.createElement('canvas'), { width: w * scale, height: h * scale });
      const ctx = canvas.getContext('2d');
      ctx.scale(scale, scale);
      ctx.drawImage(await loadSvgImage(clone), 0, 0, w, h);

      let missing = 0;
      await pool(covers, 4, async (c) => {
        try { drawCover(ctx, await loadCover(c.href), c.x, c.y, c.size); } catch { missing++; }
      });

      const blob = await canvasToBlob(canvas);
      downloadBlob(blob, `${norm(state.name).replace(/ /g, '-') || 'albums'}-ranking.png`);
      if (missing) el.status.prepend(`${missing} cover${missing > 1 ? 's' : ''} could not be loaded. `);
    } catch (e) {
      setStatus('PNG export failed.', true);
    } finally {
      el.exportBtn.disabled = false;
    }
  });

  // ---------- Events ----------
  let skipNextTrack = false;
  el.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = el.input.value.trim();
    if (!name) return;
    const url = new URL(location.href);
    url.searchParams.set('band', name);
    history.replaceState(null, '', url);
    document.title = `${name} · Album Graph`;
    // GoatCounter: count each band URL (/?band=…) as a pageview. On initial load the page
    // view is already counted by count.js with the ?band= query, so skip it there.
    if (skipNextTrack) skipNextTrack = false;
    else window.goatcounter?.count?.({ path: location.pathname + location.search, title: document.title });
    try { await searchArtist(name); } catch (err) { setStatus(`Error: ${err.message}`, true); }
  });

  el.select.addEventListener('change', () => pickCandidate(Number(el.select.value)).catch((err) => setStatus(`Error: ${err.message}`, true)));

  let filterToken = 0;
  [el.fEp, el.fCompil, el.fLive].forEach((cb) => cb.addEventListener('change', async () => {
    if (!state?.mbid) return;
    const token = ++filterToken, current = state;
    try {
      const raw = await fetchReleaseGroups(current.mbid);
      if (token !== filterToken || state !== current) return; // a newer change or artist took over
      state.fetched = filterReleaseGroups(raw);
      syncOrder(); save(); render();
      setStatus(`${albums().length} releases shown.`);
    } catch (err) { setStatus(`MusicBrainz error: ${err.message}`, true); }
  }));

  el.reset.addEventListener('click', () => {
    if (!state || !confirm(`Clear the ranking, additions and removals for ${state.name}?`)) return;
    localStorage.removeItem(STORE_PREFIX + state.key);
    openArtist({ key: state.key, name: state.name, mbid: state.mbid });
  });

  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => state && renderChart(), 150); });

  // Shareable link: ?band=Tool
  const initial = new URLSearchParams(location.search).get('band');
  if (initial) { el.input.value = initial; skipNextTrack = true; el.form.requestSubmit(); }
})();
