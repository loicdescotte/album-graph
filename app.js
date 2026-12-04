/* Album Graph — classement de discographie + courbe chronologique.
 * Données : MusicBrainz (API publique, CORS) + Cover Art Archive.
 * Aucune dépendance de build : déployable tel quel sur GitHub Pages. */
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
  const rawCache = new Map(); // mbid -> release groups bruts
  let state = null;           // { key, name, mbid, fetched:[], manual:[], removed:[], order:[] }
  let prevY = new Map();      // id -> y précédent, pour l'animation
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
    // MusicBrainz limite à ~1 requête / seconde
    const wait = lastMbCall + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    lastMbCall = Date.now();
    const res = await fetch(`${MB}${path}${path.includes('?') ? '&' : '?'}fmt=json`, { headers: { Accept: 'application/json' } });
    if (res.status === 503) { await sleep(1500); return mbFetch(path); }
    if (!res.ok) throw new Error(`MusicBrainz HTTP ${res.status}`);
    return res.json();
  }

  // ---------- Persistance ----------
  const load = (key) => { try { return JSON.parse(localStorage.getItem(STORE_PREFIX + key)); } catch { return null; } };
  function save() {
    if (!state) return;
    const { key, name, mbid, manual, removed, order } = state;
    try { localStorage.setItem(STORE_PREFIX + key, JSON.stringify({ name, mbid, manual, removed, order })); }
    catch (e) { setStatus('Stockage local plein : le classement ne sera pas conservé (image trop lourde ?).', true); }
  }

  // ---------- Recherche ----------
  async function searchArtist(name) {
    setStatus(`Recherche de « ${name} »…`);
    el.picker.hidden = true;
    const data = await mbFetch(`/artist?query=${encodeURIComponent(`artist:"${name}"`)}&limit=10`);
    candidates = (data.artists || []).filter((a) => a.score >= 50);
    if (!candidates.length) {
      setStatus(`Aucune donnée publique trouvée pour « ${name} ». Ajoutez les albums manuellement ci-dessous.`);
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

  async function fetchReleaseGroups(mbid) {
    if (rawCache.has(mbid)) return rawCache.get(mbid);
    // 1) Recherche limitée aux sorties officielles (écarte bootlegs, promos, démos)
    const q = encodeURIComponent(`arid:${mbid} AND (primarytype:album OR primarytype:ep) AND status:official`);
    let all = await pagedFetch((off) => `/release-group?query=${q}&limit=100&offset=${off}`, 'count');
    // 2) Repli : tous les release groups de l'artiste si rien d'officiel n'est référencé
    if (!all.length) all = await pagedFetch((off) => `/release-group?artist=${mbid}&type=album|ep&limit=100&offset=${off}`, 'release-group-count');
    rawCache.set(mbid, all);
    return all;
  }

  async function pagedFetch(pathAt, countKey) {
    const all = [];
    let offset = 0, total = Infinity;
    while (offset < total && offset < 1000) {
      setStatus(`Chargement de la discographie… (${all.length}${Number.isFinite(total) ? `/${total}` : ''})`);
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

    // dédoublonnage par titre : on garde la sortie la plus ancienne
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
        setStatus(`Erreur MusicBrainz : ${e.message}. Vous pouvez ajouter les albums manuellement.`, true);
      }
    }
    syncOrder();
    render();
    const n = albums().length;
    if (mbid && !el.status.classList.contains('error')) {
      setStatus(n
        ? `${n} sortie${n > 1 ? 's' : ''} pour ${name}. Il en manque ? Ajoutez-les en bas de la liste.`
        : `Aucune sortie trouvée pour ${name} avec ces filtres. Ajoutez des albums manuellement ou élargissez les filtres.`);
    }
    if (!n) el.addDetails.open = true;
  }

  // ---------- Modèle ----------
  function albums() {
    const removed = new Set(state.removed);
    return [...state.fetched.filter((a) => !removed.has(a.id)), ...state.manual];
  }
  const chrono = (a, b) => (a.date || String(a.year)).localeCompare(b.date || String(b.year)) || a.title.localeCompare(b.title);

  /** Garde l'ordre sauvegardé, ajoute les nouveaux albums à la fin (ordre chronologique). */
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

  // ---------- Liste triable ----------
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
          <div class="year">${a.year}${a.manual ? '<span class="manual">ajouté</span>' : ''}</div>
        </div>
        <button type="button" class="remove" title="Retirer de la liste" aria-label="Retirer ${esc(a.title)}">×</button>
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

  // ---------- Graphique ----------
  const SVGNS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, attrs = {}, parent) {
    const n = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (parent) parent.appendChild(n);
    return n;
  }

  /** Courbe monotone (Fritsch–Carlson) : ne dépasse jamais les points, donc reste dans le cadre. */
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
    if (!N) { el.chart.innerHTML = '<p class="empty">Aucun album à afficher.</p>'; return; }

    const rankOf = new Map(rankedList.map((a, i) => [a.id, i + 1]));
    const timeline = [...rankedList].sort(chrono);

    const C = {
      surface: cssVar('--surface'), text: cssVar('--text'), text2: cssVar('--text-2'),
      grid: cssVar('--grid'), accent: cssVar('--accent'),
    };

    // Géométrie : espacement horizontal FIXE entre sorties, indépendant des années.
    // Le pas s'adapte à la largeur dispo ; sous DENSE_STEP on passe en mode compact
    // (pochettes réduites, libellés en diagonale). Sous MIN_STEP, défilement horizontal.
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
      'aria-label': `Classement des albums de ${state.name} dans l'ordre chronologique`,
      'font-family': 'system-ui, -apple-system, Segoe UI, Roboto, sans-serif' });

    // Titre (utile pour l'export)
    const ttl = svgEl('text', { x: 16, y: 22, fill: C.text, 'font-size': 15, 'font-weight': 700 }, svg);
    ttl.textContent = `${state.name} — mon classement`;

    // Grille horizontale (un trait par rang, allégée si beaucoup d'albums)
    const g = svgEl('g', {}, svg);
    const every = N <= 15 ? 1 : Math.ceil(N / 12);
    for (let r = 1; r <= N; r++) {
      if ((r - 1) % every !== 0 && r !== N) continue;
      svgEl('line', { x1: padL - 24, x2: width - padR + 24, y1: yOf(r), y2: yOf(r), stroke: C.grid }, g);
      const lbl = svgEl('text', { x: padL - 34, y: yOf(r) + 4, 'text-anchor': 'end', fill: C.text2, 'font-size': 12 }, g);
      lbl.textContent = `#${r}`;
    }

    // Courbe + aire
    const area = svgEl('path', { fill: C.accent, 'fill-opacity': 0.12 }, svg);
    const curve = svgEl('path', { fill: 'none', stroke: C.accent, 'stroke-width': 2.5, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }, svg);

    // Colonnes : guide, point, pochette, titre, année, zone de survol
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
      svgEl('rect', { x: cx, y: cy, width: cover, height: cover, rx: 3, fill: C.grid }, col);
      if (a.cover) {
        const img = svgEl('image', { x: cx, y: cy, width: cover, height: cover, href: a.cover, 'clip-path': `url(#${clipId})`, preserveAspectRatio: 'xMidYMid slice' }, col);
        img.addEventListener('error', () => img.remove());
      }
      svgEl('title', {}, col).textContent = `${a.title} (${a.year})`;
      if (dense) {
        // libellé en diagonale : « année · titre », qui descend vers la gauche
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

    // Tronque les titres trop longs pour la place disponible
    labels.forEach(([t, node]) => {
      let s = node.firstChild.nodeValue;
      while (s.length > 1 && t.getComputedTextLength() > labelW) { s = s.slice(0, -1); node.firstChild.nodeValue = s.trimEnd() + '…'; }
    });

    // Animation des points vers leur nouveau rang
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
      <span>Rang ${rank} / ${N}</span></div>`;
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

  // ---------- Ajout manuel ----------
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
      try { cover = await fileToDataUrl(el.addFile.files[0]); } catch { setStatus("Impossible de lire l'image.", true); }
    }
    state.manual.push({ id: `manual-${Date.now()}`, title, year, date: String(year), cover, manual: true, type: 'Ajout manuel' });
    syncOrder(); save(); render();
    el.addForm.reset();
    setStatus(`« ${title} » ajouté en bas du classement.`);
  });

  // ---------- Export PNG ----------
  async function toDataUrl(url) {
    if (url.startsWith('data:')) return url;
    const res = await fetch(url);
    if (!res.ok) throw new Error();
    const blob = await res.blob();
    return new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
  }

  el.exportBtn.addEventListener('click', async () => {
    const svg = el.chart.querySelector('svg');
    if (!svg) return;
    el.exportBtn.disabled = true;
    try {
      const clone = svg.cloneNode(true);
      clone.querySelectorAll('.hit, .guide').forEach((n) => n.remove());
      const bg = svgEl('rect', { width: '100%', height: '100%', fill: cssVar('--surface') });
      clone.insertBefore(bg, clone.firstChild);
      await Promise.all([...clone.querySelectorAll('image')].map(async (img) => {
        try { img.setAttribute('href', await toDataUrl(img.getAttribute('href'))); } catch { img.remove(); }
      }));
      clone.setAttribute('xmlns', SVGNS);
      const xml = new XMLSerializer().serializeToString(clone);
      const url = URL.createObjectURL(new Blob([xml], { type: 'image/svg+xml' }));
      const img = new Image();
      await new Promise((r, j) => { img.onload = r; img.onerror = j; img.src = url; });
      const scale = 2, w = +svg.getAttribute('width'), h = +svg.getAttribute('height');
      const canvas = Object.assign(document.createElement('canvas'), { width: w * scale, height: h * scale });
      const ctx = canvas.getContext('2d');
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);
      const a = Object.assign(document.createElement('a'), { download: `${norm(state.name).replace(/ /g, '-') || 'albums'}-classement.png`, href: canvas.toDataURL('image/png') });
      a.click();
    } catch (e) {
      setStatus("Échec de l'export PNG.", true);
    } finally {
      el.exportBtn.disabled = false;
    }
  });

  // ---------- Événements ----------
  el.form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = el.input.value.trim();
    if (!name) return;
    const url = new URL(location.href);
    url.searchParams.set('band', name);
    history.replaceState(null, '', url);
    try { await searchArtist(name); } catch (err) { setStatus(`Erreur : ${err.message}`, true); }
    // événement GoatCounter : quels groupes sont recherchés
    window.goatcounter?.count?.({ path: `recherche/${norm(name).replace(/ /g, '-')}`, title: name, event: true });
  });

  el.select.addEventListener('change', () => pickCandidate(Number(el.select.value)).catch((err) => setStatus(`Erreur : ${err.message}`, true)));

  [el.fEp, el.fCompil, el.fLive].forEach((cb) => cb.addEventListener('change', () => {
    if (!state?.mbid) return;
    state.fetched = filterReleaseGroups(rawCache.get(state.mbid) || []);
    syncOrder(); save(); render();
    setStatus(`${albums().length} sorties affichées.`);
  }));

  el.reset.addEventListener('click', () => {
    if (!state || !confirm(`Effacer le classement, les ajouts et les suppressions pour ${state.name} ?`)) return;
    localStorage.removeItem(STORE_PREFIX + state.key);
    openArtist({ key: state.key, name: state.name, mbid: state.mbid });
  });

  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => state && renderChart(), 150); });

  // Lien partageable : ?band=Tool
  const initial = new URLSearchParams(location.search).get('band');
  if (initial) { el.input.value = initial; el.form.requestSubmit(); }
})();
