// Page Paquets : bouton « Statistiques » sous « Comment ça marche ? ». Il ouvre une fenêtre en trois parties :
//  1) les chiffres clés : paquets ouverts, paquets par jour (moyenne, aujourd'hui, record), cartes illustrées, cartes déjà possédées ;
//  2) votre chance : une jauge (de « Pas de chance » à « Très chanceux ») et sa courbe au fil des paquets, sur la période choisie ;
//  3) les raretés obtenues comparées à celles attendues par le hasard.
// Données : l'historique par jour (stats.js, depuis l'installation) et l'historique détaillé paquet par paquet (stats.js, packLog). « Attendu » :
// part de chaque rareté dans la collection globale du jeu (/api/cards, rarityCounts), relue une fois par jour : chaque carte a la même chance de sortir.
(() => {
  const { el } = WMX.dom;
  const L = WMX.logic;
  const R = ['L', 'UR', 'SR', 'R', 'PC', 'C'];
  const NAMES = { L: 'Légendaire', UR: 'Ultra rare', SR: 'Super rare', R: 'Rare', PC: 'Peu commune', C: 'Commune' };
  const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  const today = () => new Date().toLocaleDateString('sv-SE');
  const dayLabel = (k) => `${Number(k.slice(8, 10))} ${MONTHS[Number(k.slice(5, 7)) - 1]}`;
  const nf = (n, d = 0) => Number(n).toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d });
  const isPage = () => /^\/pulls\/?$/.test(location.pathname);
  const PERIODS = [['all', 'Tout l’historique'], ['last100', '100 derniers paquets'], ['week', '7 derniers jours'], ['today', 'Aujourd’hui']];
  let period = 'all';
  try { period = localStorage.getItem('wmxPackStatsPeriod') || 'all'; } catch (_) { /* stockage indisponible */ }

  /**
   * Part de chaque rareté dans le catalogue du jeu : chiffres mémorisés, sinon valeurs connues. Rendus tout de suite (la fenêtre ne doit pas attendre
   * le jeu, parfois lent pendant une ouverture de paquets) ; relus en arrière-plan au plus une fois par jour, pour la prochaine ouverture.
   */
  let refreshing = false;
  async function catalog() {
    const saved = await WMX.store.get('catalogCounts', null);
    if (!(saved?.counts && Date.now() - (saved.t || 0) < 24 * 3600000) && !refreshing) { refreshing = true; refreshCatalog().finally(() => { refreshing = false; }); }
    return saved?.counts ? saved : { counts: L.PACK_ODDS_COUNTS, total: Object.values(L.PACK_ODDS_COUNTS).reduce((a, b) => a + b, 0) };
  }
  async function refreshCatalog() {
    try {
      const r = await fetch('/api/cards?page=0&sort=rarity');
      if (r.ok) {
        const j = await r.json();
        if (j?.rarityCounts && Number(j.total) > 0) {
          const c = { t: Date.now(), counts: j.rarityCounts, total: Number(j.total) };
          await WMX.store.set('catalogCounts', c);
        }
      }
    } catch (_) { /* jeu injoignable : valeurs connues */ }
  }

  /** Cartes de la période choisie : raretés comptées, paquets, et paquets détaillés (pour la courbe). Le paquet PRO du jour n'entre pas dans la chance. */
  function slice(p, history, log) {
    const normal = log.filter((e) => !e.pro);
    const since = (ms) => normal.filter((e) => e.t >= ms);
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const weekStart = dayStart.getTime() - 6 * 86400000;
    const fromHistory = (keys) => {
      const counts = { C: 0, PC: 0, R: 0, SR: 0, UR: 0, L: 0 };
      let packs = 0;
      for (const k of keys) { const d = history[k]; if (!d) continue; packs += d.packs || 0; for (const r of R) counts[r] += d.rarity?.[r] || 0; }
      const days = new Set(keys);
      const pro = log.filter((e) => e.pro && days.has(new Date(e.t).toLocaleDateString('sv-SE')));
      const minus = L.packCounts(pro);
      for (const r of R) counts[r] = Math.max(0, counts[r] - minus[r]);
      return { counts, packs: Math.max(0, packs - pro.length) };
    };
    const daily = (keys) => [...keys].sort().map((day) => ({ day, ...fromHistory([day]) })).filter((d) => d.packs > 0);
    // Paquet par paquet quand l'historique détaillé couvre toute la période ; sinon (paquets ouverts avant la version 1.1.41) le total par jour.
    const logFirst = log.length ? log[0].t : Infinity;
    if (p === 'last100') { const e = normal.slice(-100); return { counts: L.packCounts(e), packs: e.length, entries: e }; }
    if (p === 'today' || p === 'week') {
      const start = p === 'today' ? dayStart.getTime() : weekStart;
      if (logFirst <= start || !Object.keys(history).length) { const e = since(start); return { counts: L.packCounts(e), packs: e.length, entries: e }; }
      const keys = Object.keys(history).filter((k) => new Date(`${k}T00:00:00`).getTime() >= start);
      return { ...fromHistory(keys), entries: since(start), days: daily(keys) };
    }
    const keys = Object.keys(history);
    if (!keys.length) return { counts: L.packCounts(normal), packs: normal.length, entries: normal };
    return { ...fromHistory(keys), entries: normal, days: daily(keys) };
  }

  /**
   * Courbe d'une période. Paquet par paquet quand le détail la couvre entière ; sinon un point par jour d'après les totaux (chaque point reprend
   * tout depuis le début de la période : le dernier est la chance affichée par la jauge). Un seul jour partiellement détaillé : les paquets détaillés.
   */
  function curveOf(s, odds) {
    const partial = s.entries.length < s.packs;
    if (partial && s.days?.length > 1) {
      const acc = { C: 0, PC: 0, R: 0, SR: 0, UR: 0, L: 0 };
      let packs = 0;
      const points = s.days.map((d) => {
        for (const r of R) acc[r] += d.counts[r];
        packs += d.packs;
        return { v: L.luckOf(acc, odds)?.pct ?? 50, tip: `Au ${dayLabel(d.day)}, après ${nf(packs)} paquets` };
      });
      return { title: 'Jour après jour', points, min: 2, first: dayLabel(s.days[0].day), last: dayLabel(s.days[s.days.length - 1].day),
        note: 'Un point par jour : chacun reprend tous les paquets depuis le début de la période. Le détail paquet par paquet n’existe que depuis la version 1.1.41.' };
    }
    // Un point par paquet. Les paquets sans détail (ouverts avant les paquets détaillés) comptent ensemble, en point de départ : la courbe porte
    // ainsi sur les mêmes paquets que la jauge et finit sur le même chiffre.
    const before = partial && s.entries.length ? s.packs - s.entries.length : 0;
    const acc = { C: 0, PC: 0, R: 0, SR: 0, UR: 0, L: 0 };
    if (before) { const detailed = L.packCounts(s.entries); for (const r of R) acc[r] = Math.max(0, s.counts[r] - detailed[r]); }
    const points = [];
    const start = before ? L.luckOf(acc, odds) : null;
    if (start) points.push({ v: start.pct, tip: `Après les ${nf(before)} premiers paquets` });
    s.entries.forEach((e, i) => {
      const c = L.packCounts([e]);
      for (const r of R) acc[r] += c[r];
      const luck = L.luckOf(acc, odds);
      if (luck) points.push({ v: luck.pct, tip: `Après ${nf(before + i + 1)} paquet${before + i ? 's' : ''}` });
    });
    const total = before + s.entries.length;
    return { title: 'Au fil des paquets', points, min: before ? 2 : 3, first: before ? `${nf(before)} premiers paquets` : '1er paquet', last: `${nf(total)}e paquet`,
      note: before ? `Le premier point regroupe vos ${nf(before)} premiers paquets, qui n’ont pas de détail ; ensuite, un point par paquet.` : '' };
  }

  // --- Fenêtre ----------------------------------------------------------------------------------------------------------------------
  let back = null;
  const close = () => { back?.remove(); back = null; document.removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape' && back) { e.stopPropagation(); close(); } };

  function kpi(label, value, rows = [], hint = '') {
    return el('div', { class: 'wmx-ps-kpi', title: hint },
      el('span', { class: 'wmx-ps-kpi-label' }, label),
      el('b', { class: 'wmx-ps-kpi-value' }, value),
      ...rows.map((row) => (typeof row === 'string' ? el('span', { class: 'wmx-ps-kpi-hint' }, row) : el('div', { class: 'wmx-ps-kpi-row' }, el('span', {}, row[0]), el('strong', {}, row[1])))));
  }

  /** Jauge en cinq zones, curseur à la position de la chance. */
  const shown = (pct) => Math.max(1, Math.min(99, pct)); // « plus de chance que 100 joueurs sur 100 » n'a pas de sens
  function gauge(pct) {
    const zones = [['bad', 'Pas de chance'], ['low', 'Un peu en dessous'], ['mid', 'Dans la moyenne'], ['good', 'Chanceux'], ['great', 'Très chanceux']];
    const z = L.luckZone(pct).key;
    return el('div', { class: 'wmx-ps-gauge', role: 'img', 'aria-label': `Chance : ${shown(pct)} sur 100` },
      el('div', { class: 'wmx-ps-gauge-bar' }, ...zones.map(([k]) => el('span', { class: `wmx-ps-zone ${k}${k === z ? ' on' : ''}` })),
        el('span', { class: 'wmx-ps-marker', style: `left:${shown(pct)}%` }, el('b', {}, String(shown(pct))))),
      el('div', { class: 'wmx-ps-gauge-labels' }, ...zones.map(([k, t]) => el('span', { class: k === z ? 'on' : '' }, t))));
  }

  /** Courbe de la chance, avec les cinq zones en fond et le détail au survol. */
  function chart({ points, min, first, last }) {
    const series = points.map((p) => p.v);
    const W = 640, H = 170, P = 6;
    const svgNS = 'http://www.w3.org/2000/svg';
    const box = el('div', { class: 'wmx-ps-chart' });
    if (series.length < min) {
      box.append(el('p', { class: 'wmx-ps-empty' }, series.length ? 'La courbe apparaîtra après quelques paquets de plus.' : 'Aucun paquet enregistré sur cette période. La courbe se remplira au fil de vos prochains paquets.'));
      return box;
    }
    // Au plus 320 points dessinés (les plus longues séries sont échantillonnées), chaque point garde sa légende.
    const step = Math.max(1, Math.ceil(series.length / 320));
    const pts = [];
    for (let i = 0; i < series.length; i += step) pts.push([i, series[i]]);
    if (pts[pts.length - 1][0] !== series.length - 1) pts.push([series.length - 1, series[series.length - 1]]);
    const x = (i) => P + (i / (series.length - 1)) * (W - 2 * P);
    const y = (v) => P + (1 - v / 100) * (H - 2 * P);
    const mk = (tag, attrs) => { const n = document.createElementNS(svgNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); return n; };
    const svg = mk('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', class: 'wmx-ps-svg' });
    [['great', 80, 100], ['good', 60, 80], ['mid', 40, 60], ['low', 20, 40], ['bad', 0, 20]].forEach(([k, a, b]) => svg.append(mk('rect', { x: 0, y: y(b), width: W, height: y(a) - y(b), class: `wmx-ps-band ${k}` })));
    svg.append(mk('line', { x1: 0, x2: W, y1: y(50), y2: y(50), class: 'wmx-ps-mid' }));
    svg.append(mk('polyline', { points: pts.map(([i, v]) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' '), class: 'wmx-ps-line' }));
    const cursor = mk('line', { x1: 0, x2: 0, y1: 0, y2: H, class: 'wmx-ps-cursor' });
    const dot = mk('circle', { r: 4.5, class: 'wmx-ps-dot', cx: x(series.length - 1), cy: y(series[series.length - 1]) });
    cursor.style.display = 'none';
    svg.append(cursor, dot);
    const tip = el('div', { class: 'wmx-ps-tip' });
    tip.hidden = true;
    const show = (i) => {
      const v = series[i];
      cursor.style.display = '';
      cursor.setAttribute('x1', x(i)); cursor.setAttribute('x2', x(i));
      dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(v));
      tip.hidden = false;
      tip.replaceChildren(el('b', {}, points[i].tip), el('span', {}, `${L.luckZone(v).label} : ${shown(v)} sur 100`));
      tip.style.left = `${(x(i) / W) * 100}%`;
      tip.style.transform = `translateX(-${(x(i) / W) * 100}%)`; // à gauche du curseur au bord droit, à droite au bord gauche
    };
    const reset = () => { cursor.style.display = 'none'; tip.hidden = true; dot.setAttribute('cx', x(series.length - 1)); dot.setAttribute('cy', y(series[series.length - 1])); };
    svg.addEventListener('mousemove', (e) => {
      const r = svg.getBoundingClientRect();
      const i = Math.round(((e.clientX - r.left) / Math.max(1, r.width)) * (series.length - 1));
      show(Math.max(0, Math.min(series.length - 1, i)));
    });
    svg.addEventListener('mouseleave', reset);
    box.append(svg, tip, el('div', { class: 'wmx-ps-axis' }, el('span', {}, first), el('span', {}, last)));
    return box;
  }

  /** Une ligne par rareté : obtenues, attendues, écart, et deux barres côte à côte. */
  function rarityRows(counts, expected) {
    const max = Math.max(1, ...R.map((r) => Math.max(counts[r] || 0, expected[r] || 0)));
    return el('div', { class: 'wmx-ps-rar' },
      el('div', { class: 'wmx-ps-rar-head' }, el('span', {}, 'Rareté'), el('span', {}, 'Obtenues'), el('span', {}, 'Attendues'), el('span', {}, 'Écart')),
      ...R.map((r) => {
        const got = counts[r] || 0;
        const exp = expected[r] || 0;
        const diff = got - exp;
        const d = Math.abs(diff) < 0.05 ? 'flat' : diff > 0 ? 'up' : 'down';
        const dec = exp < 10 ? 1 : 0;
        return el('div', { class: 'wmx-ps-rar-row', style: `--rgb:${WMX.RARITY_RGB?.[r] || '160 175 168'}`, title: `${NAMES[r]} : ${nf(got)} obtenue${got > 1 ? 's' : ''}, ${nf(exp, dec)} attendue${exp >= 2 ? 's' : ''} par le hasard` },
          el('span', { class: 'wmx-ps-rar-name' }, el('b', {}, r), NAMES[r]),
          el('strong', {}, nf(got)),
          el('span', { class: 'wmx-ps-rar-exp' }, nf(exp, dec)),
          el('span', { class: `wmx-ps-diff ${d}` }, d === 'flat' ? 'pile' : `${diff > 0 ? '+' : '−'}${nf(Math.abs(diff), dec)}`),
          el('div', { class: 'wmx-ps-bars' },
            el('i', { class: 'got', style: `width:${(got / max) * 100}%` }),
            el('i', { class: 'exp', style: `width:${(exp / max) * 100}%` })));
      }),
      el('div', { class: 'wmx-ps-legend' }, el('span', { class: 'got' }, 'Obtenues'), el('span', { class: 'exp' }, 'Attendues par le hasard')));
  }

  // Un second clic pendant le chargement n'ouvre pas une deuxième fenêtre (elle ne se refermait plus).
  let opening = false;
  async function open() {
    if (back || opening) return;
    opening = true;
    try { await show(); } finally { opening = false; }
  }
  async function show() {
    const [history, log, cat, held] = await Promise.all([WMX.stats.history(), WMX.stats.packs(), catalog(), WMX.stats.heldCount()]);
    const odds = L.packOdds(cat.counts);
    const days = L.packDays(history, today());
    const body = el('div', { class: 'wmx-ps-body' });
    const draw = () => {
      // 1) Chiffres clés
      const logged = log.reduce((n, e) => n + String(e.r || '').split(',').filter(Boolean).length, 0);
      const img = log.reduce((n, e) => n + (e.img || 0), 0);
      const dupKnown = log.filter((e) => e.dup != null);
      const dup = dupKnown.reduce((n, e) => n + e.dup, 0);
      const partial = days && log.length < days.total;
      const kpis = el('div', { class: 'wmx-ps-kpis' },
        kpi('Paquets ouverts', days ? nf(days.total) : '0', days ? [['Depuis le', dayLabel(days.first)]] : []),
        kpi('Par jour', days ? nf(days.avg, days.avg < 10 ? 1 : 0) : '0', days ? [['Aujourd’hui', nf(days.today)], ['Record', `${nf(days.record.packs)} le ${dayLabel(days.record.day)}`]] : [], 'Moyenne du premier jour à aujourd’hui, jours sans paquet compris.'),
        kpi('Cartes illustrées', logged ? nf(img) : '—', logged ? [['Part des cartes', `${nf((img / logged) * 100)} %`], ['Sans illustration', nf(logged - img)]] : ['Compté à partir de vos prochains paquets'], partial ? `Sur les ${nf(log.length)} paquets enregistrés en détail (depuis la version 1.1.41).` : ''),
        kpi('Déjà possédées', dupKnown.length ? nf(dup) : '—', dupKnown.length ? [['Part des cartes', `${nf((dup / Math.max(1, dupKnown.length * 5)) * 100)} %`]] : ['Compté à partir de vos prochains paquets'], 'Cartes tirées que vous aviez déjà au moment de l’ouverture.'));
      const heldNote = held ? el('p', { class: 'wmx-ps-note wmx-ps-held' }, `${nf(held)} paquet${held > 1 ? 's' : ''} ouvert${held > 1 ? 's' : ''} par l’ouverture automatique ${held > 1 ? 'seront comptés' : 'sera compté'} quand vous l’arrêterez : leurs cartes, mises de côté, ne sont pas encore révélées.`) : '';
      const note = partial && log.length ? el('p', { class: 'wmx-ps-note' }, `Cartes illustrées et déjà possédées : comptées sur vos ${nf(log.length)} derniers paquets, enregistrés en détail depuis la version 1.1.41.`) : '';

      // 2) Chance
      const s = slice(period, history, log);
      const luck = L.luckOf(s.counts, odds);
      const seg = el('div', { class: 'wmx-ps-seg', role: 'tablist' }, ...PERIODS.map(([k, t]) => el('button', { type: 'button', role: 'tab', 'aria-selected': String(k === period), class: k === period ? 'on' : '',
        onclick: () => { period = k; try { localStorage.setItem('wmxPackStatsPeriod', k); } catch (_) { /* sans effet */ } draw(); } }, t)));
      const curve = luck ? curveOf(s, odds) : null;
      if (curve && period === 'last100' && s.packs < 100 && days && days.total > s.packs) curve.note = `Seuls ${nf(s.packs)} paquets sont enregistrés en détail pour l’instant (depuis la version 1.1.41).`;
      const luckBox = luck
        ? el('div', { class: 'wmx-ps-luck' },
          el('div', { class: 'wmx-ps-luck-head' },
            el('div', {}, el('b', { class: `wmx-ps-verdict ${L.luckZone(luck.pct).key}` }, L.luckZone(luck.pct).label),
              el('p', {}, `Vous avez eu plus de chance que ${shown(luck.pct)} joueurs sur 100 qui auraient ouvert autant de paquets.`)),
            el('div', { class: 'wmx-ps-count' }, el('b', {}, nf(s.packs)), el('span', {}, `paquet${s.packs > 1 ? 's' : ''}`))),
          gauge(luck.pct),
          el('p', { class: 'wmx-ps-note wmx-ps-rule' }, `Chaque carte rapporte des points selon sa difficulté à obtenir : une Ultra rare vaut environ ${nf(odds.R / odds.UR)} Rares, une Légendaire environ ${nf(odds.R / odds.L)}. Votre total est comparé à celui de joueurs ayant ouvert autant de cartes.`),
          el('h4', {}, curve.title),
          chart(curve),
          curve.note ? el('p', { class: 'wmx-ps-note wmx-ps-curve-note' }, curve.note) : '')
        : el('p', { class: 'wmx-ps-empty' }, 'Aucun paquet ouvert sur cette période.');

      // 3) Raretés
      const rar = luck ? rarityRows(s.counts, luck.expected) : '';
      body.replaceChildren(
        el('section', { class: 'wmx-ps-sec' }, kpis, heldNote, note),
        el('section', { class: 'wmx-ps-sec' }, el('div', { class: 'wmx-ps-sec-head' }, el('h3', {}, 'Votre chance'), seg), luckBox),
        luck ? el('section', { class: 'wmx-ps-sec' }, el('div', { class: 'wmx-ps-sec-head' }, el('h3', {}, 'Raretés obtenues et attendues')), rar,
          el('p', { class: 'wmx-ps-note' }, `« Attendues » : ce que donnerait le hasard, d’après la collection globale du jeu (${nf(cat.total)} cartes). Chaque carte a la même chance de sortir : une rareté sort d’autant plus souvent qu’elle compte de cartes. Le paquet PRO du jour n’est pas compté dans la chance (à partir de la version 1.1.41).`)) : '');
    };
    draw();
    const dlg = el('div', { class: 'wmx-dlg wmx-ps', role: 'dialog', 'aria-label': 'Statistiques d’ouverture' },
      el('button', { type: 'button', class: 'wmx-dlg-x', title: 'Fermer', 'aria-label': 'Fermer', onclick: close }, '×'),
      el('h2', { class: 'wmx-ps-title' }, 'Statistiques d’ouverture'), body);
    back = el('div', { class: 'wmx-dlg-back wmx-ps-back' }, dlg);
    back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
    document.addEventListener('keydown', onKey, true);
    document.body.append(back);
  }

  // --- Bouton sous « Comment ça marche ? » -----------------------------------------------------------------------------------------
  const ICON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/></svg>';
  function place() {
    if (!isPage()) return;
    if (document.querySelector('.wmx-ps-open')?.isConnected) return;
    const how = [...document.querySelectorAll('main button, main a')].find((b) => /^Comment ça marche/.test(b.textContent.trim()));
    if (!how) return;
    const ico = el('span', { class: 'wmx-ps-ico' });
    WMX.dom.svg(ico, ICON);
    const btn = el('button', { type: 'button', class: 'wmx-ps-open', title: 'Vos statistiques d’ouverture de paquets', onclick: open }, ico, 'Statistiques');
    // Sous « Comment ça marche ? » : si le jeu range ce lien dans une ligne (flex), le bouton passe sous toute la ligne, centré au-dessus du paquet.
    const host = how.parentElement;
    const cs = host ? getComputedStyle(host) : null;
    const inRow = cs && /flex/.test(cs.display) && !/column/.test(cs.flexDirection);
    (inRow && host !== document.querySelector('main') ? host : how).after(el('div', { class: 'wmx-ps-openrow' }, btn));
  }
  let timer = null;
  WMX.register({
    name: 'pack-stats',
    match: /^\/pulls/,
    init() {
      new MutationObserver((muts) => { if (WMX.dom.foreign(muts)) { clearTimeout(timer); timer = setTimeout(place, 200); } }).observe(document.body, { childList: true, subtree: true });
      place();
    },
  });
  WMX.packStats = { open, place, slice, catalog };
})();
