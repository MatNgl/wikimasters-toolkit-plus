// Fonctions pures (sans DOM ni stockage) : testables avec `npm test` (dossier tests/).
(function (root) {
  const HOUR = 3600 * 1000;

  const L = {
    HOUR,
    /** Durée de validité d'un prix : 24 h pour toutes les cartes et sur toutes les pages (les moyennes bougent vite). Au-delà, il est relu. */
    priceTtl() {
      return 24 * HOUR;
    },
    /** Sur le marché (liste, page d'une enchère, bulle), une moyenne de plus de 24 h est relue : les moyennes bougent vite. */
    MARKET_TTL: 24 * HOUR,
    /** « moins d'une heure », « 3 h », « 2 jours ». */
    ageText(ms) {
      const h = Math.floor(Math.max(0, ms) / HOUR);
      if (h < 1) return 'moins d’une heure';
      if (h < 24) return `${h} h`;
      const d = Math.floor(h / 24);
      return `${d} jour${d > 1 ? 's' : ''}`;
    },
    /**
     * Fraîcheur d'une moyenne affichée sur le marché : `ageMs` (âge du prix), `loading` (relecture en cours).
     * Rend { state: 'fresh' | 'stale' | 'loading', icon, line } : `line` est la ligne affichée au survol.
     */
    priceFreshness(ageMs, loading = false) {
      if (ageMs == null) return { state: loading ? 'loading' : 'stale', icon: loading ? '↻' : '!', line: loading ? 'Moyenne en cours de chargement…' : 'Moyenne jamais chargée' };
      const stale = ageMs >= L.MARKET_TTL;
      if (!stale) return { state: 'fresh', icon: '✓', line: `Moyenne à jour · chargée il y a ${L.ageText(ageMs)}` };
      return loading
        ? { state: 'loading', icon: '↻', line: `Moyenne non à jour depuis ${L.ageText(ageMs)} · actualisation en cours…` }
        : { state: 'stale', icon: '!', line: `Moyenne non à jour depuis ${L.ageText(ageMs)} · elle sera actualisée` };
    },
    /** Entrée de cache { t, s } encore valable ? */
    isFresh(entry, now = Date.now()) {
      return !!entry && Number.isFinite(entry.t) && now - entry.t < L.priceTtl(entry.s);
    },
    /**
     * Plan d'un chargement de prix : d'abord les cartes dont le prix n'a JAMAIS été chargé ; ce n'est qu'une fois toutes passées
     * au moins une fois qu'on actualise celles dont le prix a plus de 24 h. Ne touche jamais un prix encore valable.
     * `has(it)` : un prix a déjà été chargé ; `fresh(it)` : il a moins de 24 h.
     */
    priceBatch(items, has, fresh) {
      const missing = items.filter((it) => !has(it));
      const stale = items.filter((it) => has(it) && !fresh(it));
      return { missing, stale, todo: missing.length ? missing : stale, refresh: !missing.length && stale.length > 0 };
    },
    /** Pause (en secondes) après un refus du jeu : grandit à chaque refus consécutif ; Retry-After l'emporte s'il est plus long. */
    limitWait(blocks, retryAfterSec = 0) {
      const own = Math.min(60, 6 * Math.max(1, blocks));
      const ra = Number.isFinite(retryAfterSec) ? Math.min(120, Math.max(0, retryAfterSec)) : 0;
      return Math.max(own, ra);
    },
    /** Écart entre deux requêtes : ralenti après un refus, retrouvé très progressivement après des succès. */
    nextGap(gap, blocked, base = 600, max = 2500) {
      return blocked ? Math.min(max, Math.round(gap * 1.5)) : Math.max(base, Math.round(gap * 0.98));
    },
    /** Temps restant lisible. */
    fmtLeft(ms) {
      if (ms <= 0) return 'Terminée';
      const s = Math.floor(ms / 1000);
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min ${String(s % 60).padStart(2, '0')} s`;
    },
    /** « ok » | « low » (moins de 5 min : rouge) | « urgent » (moins de 2 min : alerte) | « ended ». */
    timeState(ms) {
      if (ms <= 0) return 'ended';
      if (ms < 2 * 60 * 1000) return 'urgent';
      if (ms < 5 * 60 * 1000) return 'low';
      return 'ok';
    },
    /** Valeur moyenne d'un paquet, ou null sans paquet. */
    packAverage(totalValue, packs) {
      return packs > 0 && Number.isFinite(totalValue) ? Math.round(totalValue / packs) : null;
    },
    /** Nombre de couronnes selon le nombre de cartes ouvertes : 1 jusqu'à 7 cartes, 2 jusqu'à 14, 3 au-delà. */
    crownCount(cards) {
      return cards >= 15 ? 3 : cards >= 8 ? 2 : cards >= 1 ? 1 : 0;
    },
    /** Indices (dans `values`) des cartes les plus chères qui reçoivent une couronne ; les cartes sans prix n'en reçoivent pas. */
    crownIndexes(values) {
      const n = L.crownCount(values.length);
      return values.map((v, i) => [Number(v), i]).filter(([v]) => v > 0).sort((a, b) => b[0] - a[0] || a[1] - b[1]).slice(0, n).map(([, i]) => i);
    },
    /**
     * Règle de mise automatique saisie par l'utilisateur → règle normalisée, ou null si invalide.
     * mode « outbid » : dès qu'on est surenchéri ; mode « time » : quand il reste `amount` secondes (ou minutes).
     * Plafond : capMode « abs » (valeur `cap` en W) ou « avg » (moyenne du marché + `capPct` %, négatif = sous la moyenne) ; sinon aucun.
     */
    parseAutoRule({ mode, amount, unit, capMode, cap, capPct } = {}) {
      const rule = {};
      const c = Math.floor(Number(cap));
      if ((capMode === 'abs' || (capMode === undefined && cap !== undefined)) && Number.isFinite(c) && c > 0) { rule.capMode = 'abs'; rule.cap = c; }
      else if (capMode === 'avg' && Number.isFinite(Number(capPct)) && capPct !== '' && capPct !== null) { rule.capMode = 'avg'; rule.capPct = Math.min(500, Math.max(-90, Math.round(Number(capPct)))); }
      if (mode === 'outbid') return { mode, ...rule };
      if (mode !== 'time') return null;
      const n = Number(amount) * (unit === 'min' ? 60 : 1);
      if (!Number.isFinite(n) || n <= 0) return null;
      return { mode, secs: Math.min(6 * 3600, Math.max(5, Math.round(n))), ...rule };
    },
    /** Plafond en W d'une règle (selon la moyenne du marché si besoin), ou null : pas de plafond, ou moyenne inconnue (à demander). */
    resolveCap(rule, avg) {
      if (!rule) return null;
      if (rule.capMode === 'avg') return avg > 0 ? Math.max(1, Math.round(avg * (1 + (Number(rule.capPct) || 0) / 100))) : null;
      return rule.cap > 0 ? rule.cap : null; // « abs » ou règle ancienne (plafond seul)
    },
    capLabel(rule) {
      if (!rule) return '';
      if (rule.capMode === 'avg') return rule.capPct ? `max moy. ${rule.capPct > 0 ? '+' : ''}${rule.capPct} %` : 'max moyenne';
      return rule.cap ? `max ${rule.cap} W` : '';
    },
    autoLabel(rule) {
      if (!rule) return '';
      const when = rule.mode === 'outbid' ? 'dès surenchère' : rule.secs < 120 ? `sous ${rule.secs} s` : `sous ${Math.round(rule.secs / 60)} min`;
      const cap = L.capLabel(rule);
      return `${rule.watch ? 'Veille' : 'Auto'} · ${when}${cap ? ` · ${cap}` : ''}`;
    },
    /** Part de la fenêtre restante (1 = au moins `windowMs` restantes, 0 = terminée). */
    ringFraction(ms, windowMs = 3600000) {
      return Math.min(1, Math.max(0, ms / windowMs));
    },
    /** Couleur de l'anneau : vert (loin) → jaune → rouge (proche de la fin). */
    ringColor(fraction) {
      return `hsl(${Math.round(130 * Math.min(1, Math.max(0, fraction)))} 85% 52%)`;
    },
    /** Faut-il miser maintenant ? st = { leading, msLeft, minBid (ou null), cooldownOk }. */
    autoBidDue(rule, st) {
      if (!rule || st.leading || st.msLeft <= 0 || !st.cooldownOk) return false;
      const capW = st.capW !== undefined ? st.capW : (rule.cap > 0 ? rule.cap : null);
      if (capW != null && st.minBid && st.minBid > capW) return false;
      return rule.mode === 'outbid' ? true : st.msLeft <= rule.secs * 1000;
    },
    /** Cadence d'actualisation (ms) quand des mises automatiques existent : rapide près de l'échéance, 0 s'il n'y en a pas. */
    autoPollMs(items) {
      if (!items.length) return 0;
      // Dans la fenêtre de surenchère (compteur sous le délai choisi ; moins d'1 min pour « dès surenchère ») : actualisation toutes les 2 s,
      // pour voir une surenchère adverse au plus vite et répondre avant la fin.
      if (items.some(({ rule, msLeft }) => msLeft > 0 && msLeft <= (rule.mode === 'outbid' ? 60000 : rule.secs * 1000))) return 2000;
      const near = items.some(({ rule, msLeft }) => rule.mode === 'outbid' || msLeft <= rule.secs * 1000 + 20000);
      return near ? 4000 : 10000;
    },
    /**
     * Verdict d'une enchère : prix (mise actuelle ou de départ) comparé à la moyenne du marché.
     * ≤ 85 % de la moyenne : bonne affaire ; jusqu'à 115 % : prix correct ; au-delà : trop cher.
     */
    dealVerdict(price, avg, count) {
      const p = Number(price);
      const a = Number(avg);
      if (!(a > 0) || !(p >= 0)) return { kind: 'unknown', label: 'Prix inconnu', pct: 0, low: false };
      const ratio = p / a;
      const pct = Math.round((ratio - 1) * 100);
      const low = Number(count) < 3;
      if (ratio <= 0.85) return { kind: 'deal', label: 'Bonne affaire', pct, low };
      if (ratio <= 1.15) return { kind: 'fair', label: 'Prix correct', pct, low };
      return { kind: 'high', label: 'Trop cher', pct, low };
    },
    /**
     * Moyenne du marché + verdict d'une enchère, prêts à afficher (bulle des enchères, page d'une enchère).
     * role « sale » : une de MES ventes (bénéfice / prix du marché / à perte) ; sinon une enchère à acheter (bonne affaire / correct / trop cher).
     * p = { avg, count, last } ou null (aucune vente sur le marché pour cette rareté).
     */
    priceNote(role, price, p) {
      const v = role === 'sale' ? L.saleVerdict(price, p && p.avg, p && p.count) : L.dealVerdict(price, p && p.avg, p && p.count);
      const fmt = (n) => Math.round(n).toLocaleString('fr-FR');
      return {
        kind: v.kind,
        avg: p ? 'Moy. ' + fmt(p.avg) + ' W' : 'Sans vente',
        verdict: v.kind === 'unknown' ? v.label : (v.pct > 0 ? '+' : '') + v.pct + ' % · ' + v.label,
        title: (role === 'sale' ? 'Votre vente comparée à la moyenne du marché. ' : '') + (p
          ? 'Moyenne de ' + p.count + ' vente' + (p.count > 1 ? 's' : '') + ' de cette rareté · dernière vente ' + fmt(p.last) + ' W' + (v.low ? ' · peu de ventes : estimation fragile' : '')
          : 'Aucune vente de cette rareté sur le marché'),
      };
    },
    /**
     * Verdict d'une de MES ventes : le prix (mise reçue ou, à défaut, prix de départ) comparé à la moyenne du marché.
     * Au-dessus de la moyenne : bénéfice ; en dessous : à perte ; pile sur la moyenne (écart arrondi à 0 %) : prix du marché.
     * (Pour une enchère à ACHETER, les mots sont autres : voir dealVerdict.)
     */
    saleVerdict(price, avg, count) {
      const p = Number(price);
      const a = Number(avg);
      if (!(a > 0) || !(p >= 0)) return { kind: 'unknown', label: 'Prix inconnu', pct: 0, low: false };
      const ratio = p / a;
      const pct = Math.round((ratio - 1) * 100);
      const low = Number(count) < 3;
      if (pct > 0) return { kind: 'profit', label: 'Bénéfice', pct, low };
      if (pct === 0) return { kind: 'even', label: 'Prix du marché', pct, low };
      return { kind: 'loss', label: 'À perte', pct, low };
    },
    /**
     * Assistant de vente : quelles cartes mettre en vente pour remplir les emplacements libres.
     * items : cartes de l'inventaire { card_id, title, rarity, starred, count, tags: [{ name }] }.
     * o : { tags: [noms], free: emplacements à remplir, busy: Set(card_id) déjà en vente/en file, skip: { card_id: jusqu'à (ms) },
     *       log: { card_id: [dates de mise en vente auto] }, cap: moyenne maximale (W), now, perDay: mises en vente max par carte et par 24 h, avg: (carte) => moyenne ou null }.
     * Jamais une carte favorite, déjà en vente, écartée (annulée à la main, échecs répétés) ou déjà remise en vente trop souvent ;
     * les cartes les plus chères d'abord.
     */
    pickAutoSell(items, o) { return L.autoSellPlan(items, o).eligible.slice(0, Math.max(0, o.free || 0)); },
    /**
     * Mêmes règles que pickAutoSell, détaillées : `tagged` (cartes portant une étiquette choisie), `eligible` (triées, les plus chères d'abord)
     * et `excluded` : chaque carte étiquetée mise de côté avec sa raison ('gone' | 'favorite' | 'busy' | 'skipped' | 'capped' | 'perDay' | 'later' : rareté
     * suivante, qui attend la fin de `after`) et, pour 'skipped', la date de fin de l'écart. Sert à expliquer pourquoi telle carte n'est pas (re)mise en vente.
     * Avec une liste de raretés : `byRar` (par rareté : eligible, waiting, onSale, capped, favorite, gone, done), `current` (rareté servie), `outside`.
     * Rotation (o.round : { card_id: date } des cartes déjà passées dans le tour en cours ; absent : pas de rotation) : une carte déjà passée est écartée ('round')
     * jusqu'à ce que toutes les autres le soient (fin du tour : plan.round.over, à l'appelant de repartir d'un tour vide) ; elle ne retient jamais une rareté en
     * mode « une rareté à la fois », et la limite par 24 h n'a pas lieu d'être (l'appelant passe perDay Infinity). plan.round : { done, todo, total, over }.
     */
    autoSellPlan(items, o) {
      const key = (s) => String(s || '').trim().toLowerCase();
      const keys = new Set((o.tags || []).map(key).filter(Boolean));
      const day = 24 * L.HOUR;
      const perDay = o.perDay || 4;
      const avg = (it) => (o.avg && o.avg(it)) || 0;
      // o.priorityRar : raretés à vendre, dans l'ordre (ex. ['UR', 'SR']). Liste vide : toutes les raretés. Liste donnée : SEULES ces raretés sont vendues
      // (les autres sont comptées dans `outside`, jamais mises en vente). o.strict (vrai par défaut) : on ne passe à la rareté suivante que lorsque la
      // rareté en cours n'a plus AUCUNE carte à vendre : ni éligible, ni écartée pour un temps (en file, écart, limite du jour), ni en vente (o.pending :
      // [{ card_id, rarity }] cartes mises en vente par l'assistant, qui reviendront si elles ne trouvent pas preneur). Une favorite, une carte trop chère ou
      // disparue ne retient jamais la rareté (sinon l'assistant resterait bloqué indéfiniment).
      const only = [...new Set((o.priorityRar || []).map((r) => String(r).trim().toUpperCase()).filter(Boolean))];
      const strict = o.strict !== false && only.length > 0;
      const rot = !!o.round;
      const plan = { tagged: 0, eligible: [], excluded: [], outside: 0, order: only, current: null, byRar: {}, round: null };
      const stat = (r) => (plan.byRar[r] = plan.byRar[r] || { eligible: 0, waiting: 0, onSale: 0, capped: 0, favorite: 0, gone: 0, done: 0 });
      const rd = { done: 0, todo: 0, total: 0, over: false }; // rotation : cartes passées / restant à passer dans le tour
      only.forEach(stat);
      const counted = new Set();
      if (!keys.size) return plan;
      for (const it of items || []) {
        if (!(it.count > 0) || !(it.tags || []).some((t) => keys.has(key(t.name)))) continue;
        plan.tagged += 1;
        if (only.length && !only.includes(it.rarity)) { plan.outside += 1; continue; }
        counted.add(it.card_id);
        let why = null;
        let until = null;
        if (o.gone && o.gone(it)) why = 'gone';
        else if (it.starred) why = 'favorite';
        else if (rot && o.round[it.card_id]) why = 'round'; // déjà passée dans ce tour (même si elle est en vente : son tour est fait)
        else if (o.busy && o.busy.has(it.card_id)) why = 'busy';
        else if ((o.skip && o.skip[it.card_id]) > o.now) { why = 'skipped'; until = o.skip[it.card_id]; }
        else if (o.cap > 0 && avg(it) > o.cap) why = 'capped';
        else if (((o.log && o.log[it.card_id]) || []).filter((t) => o.now - t < day).length >= perDay) why = 'perDay';
        const s = stat(it.rarity);
        if (why) {
          plan.excluded.push({ card_id: it.card_id, title: it.title, rarity: it.rarity, reason: why, until, avg: avg(it) });
          if (why === 'capped') s.capped += 1; else if (why === 'favorite') s.favorite += 1; else if (why === 'gone') s.gone += 1; else if (why === 'round') { s.done += 1; rd.done += 1; } else { s.waiting += 1; rd.todo += 1; }
        } else { plan.eligible.push(it); s.eligible += 1; rd.todo += 1; }
      }
      if (rot) { rd.total = rd.done + rd.todo; rd.over = rd.done > 0 && rd.todo === 0; plan.round = rd; }
      for (const p of o.pending || []) if (p && plan.byRar[p.rarity] && !counted.has(p.card_id)) { counted.add(p.card_id); plan.byRar[p.rarity].onSale += 1; } // une carte déjà comptée (revenue, étiquetée) ne l'est pas deux fois
      // Ordre de mise en vente : par défaut la meilleure moyenne d'abord. o.order : 'avg' | 'avgLow' (moyenne la plus basse d'abord) | 'rarityHigh' | 'rarityLow'
      // (raretés hautes / basses d'abord, puis meilleure moyenne). Avec une liste de raretés : d'abord l'ordre de la liste, puis o.order dans chaque rareté.
      const rank = { L: 5, UR: 4, SR: 3, R: 2, PC: 1, C: 0 };
      const pri = only;
      const prank = (it) => { const i = pri.indexOf(it.rarity); return i < 0 ? pri.length : i; };
      if (strict) {
        const left = (r) => { const s = plan.byRar[r]; return s.eligible + s.waiting + (rot ? 0 : s.onSale); }; // rotation : une carte en vente a déjà eu son tour, elle ne retient pas la rareté
        plan.current = only.find((r) => left(r) > 0) || null;
        const later = plan.eligible.filter((it) => it.rarity !== plan.current);
        plan.eligible = plan.eligible.filter((it) => it.rarity === plan.current);
        for (const it of later) plan.excluded.push({ card_id: it.card_id, title: it.title, rarity: it.rarity, reason: 'later', until: null, avg: avg(it), after: plan.current });
      }
      plan.excluded.sort((a, b) => prank(a) - prank(b) || (rank[b.rarity] ?? 0) - (rank[a.rarity] ?? 0));
      const by = {
        avg: (a, b) => avg(b) - avg(a),
        avgLow: (a, b) => avg(a) - avg(b),
        rarityHigh: (a, b) => (rank[b.rarity] ?? 0) - (rank[a.rarity] ?? 0) || avg(b) - avg(a),
        rarityLow: (a, b) => (rank[a.rarity] ?? 0) - (rank[b.rarity] ?? 0) || avg(b) - avg(a),
      }[o.order] || ((a, b) => avg(b) - avg(a));
      plan.eligible.sort((a, b) => prank(a) - prank(b) || by(a, b) || String(a.title).localeCompare(String(b.title)));
      return plan;
    },
    /**
     * Défausse par critères : quelles cartes (et combien d'exemplaires) défausser.
     * items : cartes de l'inventaire { card_id, title, rarity, count, starred, image, tags: [{ name }] }.
     * o : {
     *   rarities: ['C', 'PC'] (vide : toutes les raretés des étiquettes choisies ; sans étiquette ni rareté, aucune carte), tag: '' (toutes) | nom d'étiquette (seulement les cartes qui la portent),
     *   includeTagged: false (sans étiquette précise : les cartes étiquetées sont gardées), keepOne: garder 1 exemplaire (seulement les doublons),
     *   maxAvg: ne jamais défausser une carte dont la moyenne atteint ce montant (0 : pas de seuil), unpriced: 'keep' | 'discard' (prix jamais chargé),
     *   keepImage: garder les cartes avec image, onlyNoImage: seulement les cartes sans image, protectTags: [noms] jamais défaussées,
     *   busy: Set(card_id) en vente ou en file, trade: Set(id de ligne de la collection) proposées dans un échange en cours, avg: (carte) => moyenne ou 0, priced: (carte) => vrai si le prix a été chargé (même « sans vente »)
     * }.
     * Jamais une favorite, jamais une carte en vente ou en file. Rend { cards: [{ ...carte, copies, avg }], copies, value, byRar: { R: exemplaires }, kept: { raison: n } }.
     */
    /**
     * Moyenne de la semaine, comme le jeu l'affiche depuis sa mise à jour du marché (nov. 2026, GET /api/marketplace/cards/{id}/price-history :
     * { by_rarity: { RARETÉ: { weekly: [{ start, avg, min, max, count }, …] } } }). La valeur affichée par le jeu est celle de la semaine en cours
     * (depuis lundi) ; sans vente cette semaine, celle de la dernière semaine qui en a eu (« prix reporté »). Rend { RARETÉ: { average, count,
     * latest, carried, week } } (format de l'ancien « résumé », que le reste de l'extension lit), sans les raretés sans aucune vente.
     * `norm` : normalise le nom de rareté du jeu (« legendaire » → « L »).
     */
    weeklySummary(history, now = Date.now(), norm = (r) => r) {
      const out = {};
      const by = history?.by_rarity || history?.byRarity || {};
      // Lundi de la semaine en cours, heure de Paris (le jeu compte ses semaines du lundi).
      const day = new Date(new Date(now).toLocaleString('en-US', { timeZone: 'Europe/Paris' }));
      day.setHours(0, 0, 0, 0);
      day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
      const monday = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
      for (const [rk, v] of Object.entries(by)) {
        const rows = (Array.isArray(v) ? v : v?.weekly || v?.weeks || [])
          .map((w) => ({ start: String(w.start ?? w.week ?? w.week_start ?? w.period_start ?? ''), avg: Number(w.avg ?? w.average ?? w.mean), count: Number(w.count ?? w.sales ?? w.n ?? 0) || 0 }))
          .filter((w) => w.start && Number.isFinite(w.avg) && w.avg > 0)
          .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
        const last = rows[rows.length - 1];
        if (!last) continue;
        const carried = last.start.slice(0, 10) < monday;
        const r = norm(rk) || rk;
        // Tendance, comme la vue du marché : la moyenne affichée comparée à celle de la semaine de ventes précédente (−15,2 % → -0.152).
        const prev = rows[rows.length - 2];
        const change = prev && prev.avg > 0 ? Math.round(((last.avg - prev.avg) / prev.avg) * 1000) / 1000 : null;
        out[r] = { average: Math.round(last.avg), count: carried ? 0 : last.count, latest: Math.round(last.avg), carried, week: last.start.slice(0, 10), change };
      }
      return out;
    },
    /**
     * Repli quand l'historique des prix n'est pas accessible (compte gratuit, refus du jeu) : dernières ventes de la carte (GET …/sales :
     * { recent: [{ final_price, settled_at, rarity }] }, la liste du formulaire « Mettre aux enchères », ouverte à tous). Par rareté : moyenne des
     * ventes de la semaine en cours (depuis lundi), sinon des dernières ventes connues (carried). Même format que weeklySummary.
     */
    recentSummary(data, now = Date.now(), norm = (r) => r) {
      const list = Array.isArray(data) ? data : data?.recent || data?.sales || [];
      const day = new Date(new Date(now).toLocaleString('en-US', { timeZone: 'Europe/Paris' }));
      day.setHours(0, 0, 0, 0);
      day.setDate(day.getDate() - ((day.getDay() + 6) % 7));
      const monday = now - (new Date(new Date(now).toLocaleString('en-US', { timeZone: 'Europe/Paris' })) - day);
      const by = new Map();
      for (const s of list) {
        const p = Number(s?.final_price ?? s?.price);
        const r = norm(s?.rarity ?? s?.snapshot_rarity) || s?.rarity;
        if (!r || !(p > 0)) continue;
        if (!by.has(r)) by.set(r, []);
        by.get(r).push({ p, t: Date.parse(s.settled_at || s.sold_at || '') || 0 });
      }
      const out = {};
      for (const [r, sales] of by) {
        sales.sort((a, b) => b.t - a.t);
        const week = sales.filter((x) => x.t >= monday);
        const use = week.length ? week : sales;
        out[r] = { average: Math.round(use.reduce((a, x) => a + x.p, 0) / use.length), count: week.length, latest: sales[0].p, carried: !week.length, recent: true };
      }
      return out;
    },
    discardPlan(items, o = {}) {
      const key = (s) => String(s || '').trim().toLowerCase();
      const rar = new Set((o.rarities || []).map((r) => String(r).trim().toUpperCase()));
      const want = new Set([...(o.tags || []), ...(o.tag ? [o.tag] : [])].map(key).filter(Boolean)); // une ou plusieurs étiquettes (vide : cartes sans étiquette)
      const protect = new Set((o.protectTags || []).map(key).filter(Boolean));
      const avg = (it) => (o.avg && o.avg(it)) || 0;
      const plan = { cards: [], copies: 0, value: 0, byRar: {}, kept: {}, unpricedCards: [] }; // unpricedCards : gardées faute de prix (à charger)
      const keep = (why) => { plan.kept[why] = (plan.kept[why] || 0) + 1; };
      // « Garder 1 exemplaire » : compté sur TOUS les exemplaires de la carte. La collection du jeu a une ligne par exemplaire (count = 1) :
      // compter ligne par ligne ne voyait jamais de doublon (rien n'était défaussé).
      const owned = new Map();
      for (const it of items || []) if (it.count > 0) owned.set(it.card_id, (owned.get(it.card_id) || 0) + it.count);
      const planned = new Map();
      for (const it of items || []) {
        if (!(it.count > 0) || (rar.size ? !rar.has(it.rarity) : !want.size)) continue; // aucune rareté cochée : toutes celles des étiquettes choisies
        const names = (it.tags || []).map((t) => key(t.name));
        if (want.size ? !names.some((n) => want.has(n)) : (names.length && !o.includeTagged)) continue; // hors du choix (pas compté comme « gardée »)
        const a = avg(it);
        let why = null;
        if (it.starred) why = 'favorite';
        else if (o.trade && (o.trade.has(it.id) || o.trade.has(it.card_id))) why = 'trade'; // dans un échange en cours : le jeu ne la défausserait pas
        else if (o.busy && o.busy.has(it.card_id)) why = 'busy';
        else if (names.some((n) => protect.has(n))) why = 'protected';
        else if (o.keepImage && it.image) why = 'image';
        else if (o.onlyNoImage && it.image) why = 'image';
        else if (o.maxAvg > 0 && a >= o.maxAvg) why = 'value';
        else if (o.unpriced !== 'discard' && o.priced && !o.priced(it)) why = 'unpriced';
        const spare = o.keepOne ? Math.min(it.count, (owned.get(it.card_id) || it.count) - (planned.get(it.card_id) || 0) - 1) : it.count; // exemplaires en trop
        if (!why && o.keepOne && spare < 1) why = 'single';
        if (why) { keep(why); if (why === 'unpriced') plan.unpricedCards.push(it); continue; }
        const copies = spare;
        planned.set(it.card_id, (planned.get(it.card_id) || 0) + copies);
        plan.cards.push({ ...it, copies, avg: a });
        plan.copies += copies;
        plan.value += a * copies;
        plan.byRar[it.rarity] = (plan.byRar[it.rarity] || 0) + copies;
      }
      const rank = { L: 5, UR: 4, SR: 3, R: 2, PC: 1, C: 0 };
      plan.cards.sort((x, y) => (rank[y.rarity] ?? 0) - (rank[x.rarity] ?? 0) || y.avg - x.avg || String(x.title).localeCompare(String(y.title)));
      return plan;
    },
    /** Stock maximum de paquets par défaut, tant que la page Paquets n'a pas été lue (le jeu affiche « N / M paquets » : M fait foi, 20 depuis nov. 2026). */
    // --- Statistiques d'ouverture : chance et paquets par jour (panneau « Statistiques » de la page Paquets) -------------------------------
    /**
     * Chances de tirer chaque rareté : part de chaque rareté dans la collection globale du jeu (/api/cards, rarityCounts : 2 800 079 cartes le
     * 29/11/2026). Le jeu l'explique : chaque carte a la même chance de sortir, une rareté sort donc d'autant plus souvent qu'elle compte de cartes.
     * Remplacé par les chiffres du jour quand l'extension les a lus.
     */
    PACK_ODDS_COUNTS: { C: 2094904, PC: 468940, R: 163529, SR: 60193, UR: 10848, L: 1665 },
    packOdds(counts = L.PACK_ODDS_COUNTS) {
      const R = ['C', 'PC', 'R', 'SR', 'UR', 'L'];
      const ok = counts && R.every((r) => Number(counts[r]) > 0);
      const src = ok ? counts : L.PACK_ODDS_COUNTS;
      const total = R.reduce((s, r) => s + Number(src[r]), 0);
      return Object.fromEntries(R.map((r) => [r, Number(src[r]) / total]));
    },
    /** Raretés d'un paquet de l'historique (« C,C,PC,R,SR ») comptées : { C: 2, PC: 1, … }. */
    packCounts(entries) {
      const out = { C: 0, PC: 0, R: 0, SR: 0, UR: 0, L: 0 };
      for (const e of entries || []) for (const r of String(e?.r || '').split(',')) if (r in out) out[r] += 1;
      return out;
    },
    /** Loi normale : part des valeurs sous z (approximation à 1e-7 près). */
    normalCdf(z) {
      const t = 1 / (1 + 0.2316419 * Math.abs(z));
      const d = 0.3989422804014327 * Math.exp((-z * z) / 2);
      const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
      return z >= 0 ? 1 - p : p;
    },
    /** Chances de chaque nombre de succès pour `m` tirages à la probabilité `q` : [[k, chance]], les cas négligeables écartés. */
    binomial(m, q) {
      if (m <= 0 || q <= 0) return [[0, 1]];
      if (q >= 1) return [[m, 1]];
      // Parti du cas le plus probable (jamais nul, même sur des dizaines de milliers de cartes), puis ramené à un total de 1.
      const mode = Math.min(m, Math.floor((m + 1) * q));
      const odd = q / (1 - q);
      const out = [[mode, 1]];
      let sum = 1;
      for (let k = mode, v = 1; k < m && v > 1e-6; k += 1) { v *= ((m - k) / (k + 1)) * odd; out.push([k + 1, v]); sum += v; }
      for (let k = mode, v = 1; k > 0 && v > 1e-6; k -= 1) { v *= k / ((m - k + 1) * odd); out.push([k - 1, v]); sum += v; }
      for (const e of out) e[1] /= sum;
      return out;
    },
    /**
     * Chance d'un ensemble de cartes tirées ({ C: n, PC: n, … }) comparée au hasard. Chaque carte rapporte des points en proportion de sa
     * difficulté à obtenir (1 / sa chance) : une carte 100 fois plus rare vaut 100 fois plus, les Ultra rares et Légendaires pèsent donc le plus.
     * Le total est classé parmi ceux de joueurs ayant tiré autant de cartes : { cards, pct : part des joueurs qui auraient fait MOINS bien
     * (égalités comptées pour moitié, 0 à 100), expected : cartes attendues par rareté }, ou null sans carte.
     * Avec de tels points, quelques cartes très rares font l'essentiel du total : une loi normale classerait mal. Les nombres de Légendaires et
     * d'Ultra rares sont donc énumérés un par un (Super rares, Rares et Peu communes aussi tant qu’on en attend moins de 8) ; seul le reste,
     * nombreux, est approché par une loi normale.
     */
    luckOf(counts, odds = L.packOdds()) {
      const R = ['C', 'PC', 'R', 'SR', 'UR', 'L'];
      const n = R.reduce((s, r) => s + (Number(counts?.[r]) || 0), 0);
      if (!n) return null;
      const order = ['L', 'UR', 'SR', 'R', 'PC', 'C']; // de la plus rare à la plus commune
      const w = order.map((r) => 1 / odds[r]);
      const got = order.reduce((s, r, i) => s + (Number(counts[r]) || 0) * w[i], 0);
      // Part des joueurs sous `target` avec `m` cartes restantes à répartir entre les raretés order[i…] (chance totale `mass`).
      const below = (i, m, target, mass) => {
        if (i === order.length - 1) { const x = m * w[i]; return x < target - 1e-6 ? 1 : x <= target + 1e-6 ? 0.5 : 0; }
        if (m === 0) return target > 1e-6 ? 1 : target >= -1e-6 ? 0.5 : 0;
        if (i >= 2 && n * odds[order[i]] >= 8) { // assez de cartes de ces raretés : loi normale
          let mu = 0;
          let sq = 0;
          for (let j = i; j < order.length; j += 1) { const q = odds[order[j]] / mass; mu += q * w[j]; sq += q * w[j] * w[j]; }
          return L.normalCdf((target - m * mu) / Math.sqrt(m * (sq - mu * mu)));
        }
        let acc = 0;
        for (const [k, chance] of L.binomial(m, odds[order[i]] / mass)) acc += chance * below(i + 1, m - k, target - k * w[i], mass - odds[order[i]]);
        return acc;
      };
      const share = below(0, n, got, 1);
      return { cards: n, pct: Math.max(0, Math.min(100, Math.round(share * 100))), expected: Object.fromEntries(R.map((r) => [r, n * odds[r]])) };
    },
    /** Zone de la jauge de chance (5 zones de 20 points). */
    luckZone(pct) {
      if (pct < 20) return { key: 'bad', label: 'Pas de chance' };
      if (pct < 40) return { key: 'low', label: 'Un peu en dessous' };
      if (pct <= 60) return { key: 'mid', label: 'Dans la moyenne' };
      if (pct <= 80) return { key: 'good', label: 'Chanceux' };
      return { key: 'great', label: 'Très chanceux' };
    },
    /** Courbe de la chance au fil des paquets : après chaque paquet, la chance de tous les paquets jusque-là (pct). */
    luckSeries(entries, odds = L.packOdds()) {
      const acc = { C: 0, PC: 0, R: 0, SR: 0, UR: 0, L: 0 };
      const out = [];
      for (const e of entries || []) {
        for (const r of String(e?.r || '').split(',')) if (r in acc) acc[r] += 1;
        const l = L.luckOf(acc, odds);
        if (l) out.push(l.pct);
      }
      return out;
    },
    /**
     * Paquets par jour d'après l'historique { 'AAAA-MM-JJ': { packs } } : total, premier jour, moyenne par jour (du premier jour à aujourd'hui,
     * jours sans paquet compris), paquets d'aujourd'hui, jour record. null sans paquet.
     */
    packDays(history, todayKey) {
      const days = Object.keys(history || {}).filter((d) => (history[d]?.packs || 0) > 0).sort();
      if (!days.length) return null;
      const total = days.reduce((s, d) => s + history[d].packs, 0);
      const dayMs = (k) => Date.UTC(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1, Number(k.slice(8, 10)));
      const span = Math.max(1, Math.round((dayMs(todayKey) - dayMs(days[0])) / 86400000) + 1);
      const best = days.reduce((b, d) => (history[d].packs > history[b].packs ? d : b), days[0]);
      return { total, first: days[0], days: span, avg: total / span, today: history[todayKey]?.packs || 0, record: { day: best, packs: history[best].packs } };
    },
    PACK_MAX: 10,
    /** Stock maximum lisible (« M » de « N / M paquets »), borné ; sinon `fallback` (ou PACK_MAX). */
    packMax(v, fallback) { const n = Math.floor(Number(v)); return n >= 1 && n <= 200 ? n : (fallback > 0 ? fallback : L.PACK_MAX); },
    /** Recharge d'un paquet (secondes) : 3 min en compte Pro, 10 min en compte classique. */
    packRegen(account) { return account === 'pro' ? 180 : 600; },
    /**
     * Délai (en secondes) lu dans une valeur de la réponse du jeu : nombre de secondes, « 5 s », « 2 min », « 1 h », date ISO, ou horodatage (s ou ms).
     * Rend null si la valeur est illisible ou vide.
     */
    waitHint(v, now = Date.now()) {
      if (v == null || v === '' || typeof v === 'boolean') return null;
      const s = String(v).trim();
      const n = Number(s.match(/\d+(\.\d+)?/)?.[0]);
      if (/^\d+(\.\d+)?$/.test(s)) { // nombre seul : horodatage (ms ou s) ou nombre de secondes
        if (n > 1e12) return Math.max(0, (n - now) / 1000);
        if (n > 1e9) return Math.max(0, n - now / 1000);
        return n;
      }
      if (/^\d+(\.\d+)?\s*(s|sec|secondes?)$/i.test(s)) return n;
      if (/^\d+(\.\d+)?\s*(min|minutes?)$/i.test(s)) return n * 60;
      if (/^\d+(\.\d+)?\s*(h|heures?)$/i.test(s)) return n * 3600;
      const t = Date.parse(s);
      return Number.isNaN(t) ? null : Math.max(0, (t - now) / 1000);
    },
    /** Heure de reprise indiquée par le jeu dans sa réponse « limite quotidienne » (secondes à attendre), ou null si elle n'en donne aucune. */
    dailyLimitHint(d, now = Date.now()) {
      for (const k of ['retry_after', 'retryAfter', 'reset_at', 'resetAt', 'resets_at', 'reset', 'resets_in', 'available_at', 'next_reset', 'next_available_at']) {
        const h = L.waitHint(d?.[k], now);
        if (h != null && h >= 30) return h; // moins de 30 s : ce n'est pas la fin d'une limite du jour
      }
      return null;
    },
    /**
     * Attente avant de réessayer l'ouverture après « limite quotidienne atteinte » : l'heure de reprise du jeu si elle est connue (+ 30 s de marge,
     * 24 h au plus), sinon un nouvel essai toutes les `minutes` minutes (30 par défaut, entre 5 et 240). Rend des secondes.
     */
    dailyLimitWait({ hintS = null, minutes = 30 } = {}) {
      if (Number.isFinite(hintS) && hintS >= 30) return Math.min(24 * 3600, Math.round(hintS) + 30);
      return Math.min(240, Math.max(5, Math.round(Number(minutes)) || 30)) * 60;
    },
    /**
     * Type de compte d'après le texte de la page Paquets : 'pro' (encadré « Pack PRO du jour », à ouvrir ou déjà réclamé, « Reviens demain »),
     * 'classic' (proposition de passer Pro), ou null (rien de concluant : page pas encore affichée).
     */
    packAccount(text) {
      const s = String(text || '');
      // Pro, paquet du jour déjà ouvert : « Déjà réclamé aujourd'hui… Reviens demain ! ».
      if (/déjà\s+réclamé|reviens\s+demain/i.test(s)) return 'pro';
      // Classique : présentation de l'offre Pro (comment passer Pro, ses avantages, son prix). Testée AVANT l'encadré : elle peut citer le « Pack PRO du jour ».
      if (/(passe[rz]?|deviens|devenir|abonne[rz]?|essaie[rz]?|découvre[rz]?)\b[^.\n]{0,40}\bpro\b|avantages?\b[^.\n]{0,60}\bpro\b|\bpro\b[^.\n]{0,40}(€|\/\s*mois|par\s+mois|abonnement)/i.test(s)) return 'classic';
      // Pro, paquet du jour pas encore ouvert (après minuit) : encadré « Pack PRO du jour » avec son bouton.
      if (/pack\s+pro\s+du\s+jour/i.test(s)) return 'pro';
      return null;
    },
    /**
     * Stock de paquets estimé à `now` d'après un relevé de la page Paquets : snap = { packs, t, nextAt (date d'arrivée du prochain paquet, ms) }
     * (ancien format accepté : nextIn en secondes au moment t). Les paquets suivants arrivent toutes les `regenS` secondes, jusqu'au maximum relevé (snap.max, sinon PACK_MAX).
     * Rend { packs, max, nextIn (s, null si plein ou inconnu), nextAt, fullAt (date où le stock sera plein) } ou null sans relevé.
     */
    packEstimate(snap, now, regenS) {
      if (!snap || !Number.isFinite(snap.t)) return null;
      const max = L.packMax(snap.max);
      const step = Math.max(1, regenS || 600) * 1000;
      let packs = Math.min(max, Math.max(0, Math.floor(Number(snap.packs) || 0)));
      let nextAt = Number.isFinite(snap.nextAt) ? snap.nextAt : (Number.isFinite(snap.nextIn) ? snap.t + snap.nextIn * 1000 : null);
      if (packs >= max) return { packs: max, max, nextIn: null, nextAt: null, fullAt: null };
      if (nextAt == null) return { packs, max, nextIn: null, nextAt: null, fullAt: null };
      if (now >= nextAt) {
        const n = 1 + Math.floor((now - nextAt) / step);
        packs = Math.min(max, packs + n);
        nextAt += n * step;
      }
      if (packs >= max) return { packs: max, max, nextIn: null, nextAt: null, fullAt: null };
      return { packs, max, nextIn: Math.max(0, (nextAt - now) / 1000), nextAt, fullAt: nextAt + (max - packs - 1) * step };
    },
    // --- Plus-values (registre des achats et des ventes au marché) -------------------------------------------------
    /**
     * Rapproche les ventes des achats : chaque vente prend l'achat le PLUS ANCIEN encore en stock de la même carte (même card_id, même rareté,
     * même version shiny), acheté avant elle. buys / sells : [{ id, t (ms), price, card_id, rarity, shiny, ... }].
     * Rend { ops, stock } : ops = achats ('buy'), reventes ('resale' : vente rapprochée d'un achat, avec buy, gain, hold) et ventes de cartes
     * non achetées ('sell') ; stock = achats pas encore revendus.
     */
    ledgerPair(buys, sells) {
      const key = (e) => `${e.card_id}|${e.rarity}|${e.shiny ? 1 : 0}`;
      const queues = new Map();
      for (const b of [...(buys || [])].sort((x, y) => x.t - y.t)) { const k = key(b); if (!queues.has(k)) queues.set(k, []); queues.get(k).push(b); }
      const used = new Set();
      const ops = (buys || []).map((b) => ({ ...b, kind: 'buy' }));
      for (const s of [...(sells || [])].sort((x, y) => x.t - y.t)) {
        const q = queues.get(key(s)) || [];
        const b = q.find((x) => !used.has(x.id) && x.t <= s.t);
        if (b) { used.add(b.id); ops.push({ ...s, kind: 'resale', buy: { id: b.id, t: b.t, price: b.price }, gain: s.price - b.price, hold: s.t - b.t }); } else ops.push({ ...s, kind: 'sell' });
      }
      ops.sort((x, y) => y.t - x.t);
      const stock = (buys || []).filter((b) => !used.has(b.id)).sort((x, y) => y.t - x.t);
      return { ops, stock };
    },
    /**
     * Moyenne du marché d'une carte au moment d'une opération e = { id, t, rarity, shiny }, d'après les ventes conclues de cette carte
     * sales = [{ id, price, t, rarity, shiny }] : ventes de la même rareté (et même version) AVANT l'opération (elle-même exclue), dans les 7 jours
     * qui la précèdent ; s'il y en a moins de 3, les 5 dernières des 30 jours précédents. Rend { v, n, w: 7 | 30 } ou null (aucune vente sur 30 jours).
     */
    avgBefore(sales, e) {
      const DAY = 24 * L.HOUR;
      const same = (sales || []).filter((s) => s && s.id !== e.id && s.price > 0 && s.t < e.t && s.t >= e.t - 30 * DAY
        && (!e.rarity || !s.rarity || s.rarity === e.rarity) && !!s.shiny === !!e.shiny).sort((a, b) => b.t - a.t);
      if (!same.length) return null;
      const week = same.filter((s) => s.t >= e.t - 7 * DAY);
      const use = week.length >= 3 ? week : same.slice(0, 5);
      return { v: Math.round(use.reduce((n, s) => n + s.price, 0) / use.length), n: use.length, w: week.length >= 3 ? 7 : 30 };
    },
    /** Début de la période qui contient t (heure locale) : 'day' → ce jour à 0 h, 'week' → lundi 0 h, 'month' → le 1er à 0 h. */
    periodStart(t, unit) {
      const d = new Date(t);
      d.setHours(0, 0, 0, 0);
      if (unit === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
      else if (unit === 'month') d.setDate(1);
      return d.getTime();
    },
    /** Période suivante (ou précédente si n < 0) : début de la période décalée de n. */
    periodShift(start, unit, n) {
      const d = new Date(start);
      if (unit === 'day') d.setDate(d.getDate() + n);
      else if (unit === 'week') d.setDate(d.getDate() + 7 * n);
      else d.setMonth(d.getMonth() + n);
      return L.periodStart(d.getTime(), unit);
    },
    /**
     * Chiffres d'une liste d'opérations (une période) : plus-value réalisée et reventes (gagnantes, à perte, détention), ventes (dont cartes non
     * achetées), achats, flux net (ventes − achats).
     */
    ledgerSummary(ops) {
      const s = { gain: 0, resales: 0, wins: 0, losses: 0, holdSum: 0, resaleSold: 0, resaleBought: 0, sold: 0, nSold: 0, soldNotBought: 0, bought: 0, nBought: 0 };
      for (const o of ops || []) {
        if (o.kind === 'buy') { s.bought += o.price; s.nBought += 1; continue; }
        s.sold += o.price; s.nSold += 1;
        if (o.kind === 'sell') { s.soldNotBought += o.price; continue; }
        s.resales += 1; s.gain += o.gain; s.holdSum += o.hold; s.resaleSold += o.price; s.resaleBought += o.buy.price;
        if (o.gain > 0) s.wins += 1; else if (o.gain < 0) s.losses += 1;
      }
      s.net = s.sold - s.bought;
      s.pct = s.resaleBought ? (s.gain / s.resaleBought) * 100 : 0;
      s.hold = s.resales ? s.holdSum / s.resales : 0;
      return s;
    },
    /** Durée de détention lisible : « 45 min », « 3 h », « 2 j ». */
    holdText(ms) {
      const m = Math.round(Math.max(0, ms) / 60000);
      if (m < 60) return `${m} min`;
      const h = Math.round(m / 60);
      return h < 48 ? `${h} h` : `${Math.round(h / 24)} j`;
    },
    /**
     * Bilan d'un échange vu de MON côté. give / get : { cards: [{ avg (moyenne ou null), priced (prix chargé, même « sans vente ») }], w: wikibidous }.
     * Une carte « sans vente » compte 0 W ; une carte au prix pas encore chargé rend l'estimation incomplète (`missing`).
     * Rend { give, get, diff (get − give), pct (écart rapporté à ce que je donne), kind: 'win' | 'loss' | 'even' | 'pending', label, missing, noSale }.
     * « Équilibré » : écart de 5 % au plus (ou 2 W au plus).
     */
    tradeBalance(give, get) {
      const side = (s) => {
        let v = Number(s?.w) || 0; let missing = 0; let noSale = 0;
        for (const c of s?.cards || []) { if (c.avg > 0) v += c.avg; else if (c.priced) noSale += 1; else missing += 1; }
        return { v, missing, noSale };
      };
      const a = side(give); const b = side(get);
      const diff = b.v - a.v;
      const base = Math.max(a.v, b.v, 1);
      const pct = a.v > 0 ? Math.round((diff / a.v) * 100) : (b.v > 0 ? 100 : 0);
      const missing = a.missing + b.missing;
      const fmt = (n) => Math.round(Math.abs(n)).toLocaleString('fr-FR');
      let kind; let label;
      if (missing) { kind = 'pending'; label = `Estimation en cours (${missing} prix à charger)`; }
      else if (Math.abs(diff) <= 2 || Math.abs(diff) / base <= 0.05) { kind = 'even'; label = 'Échange équilibré'; }
      else if (diff > 0) { kind = 'win'; label = `Avantageux : vous gagnez ${fmt(diff)} W${a.v > 0 ? ` (+${pct} %)` : ''}`; }
      else { kind = 'loss'; label = `Désavantageux : vous perdez ${fmt(diff)} W${a.v > 0 ? ` (${pct} %)` : ''}`; }
      return { give: a.v, get: b.v, diff, pct, kind, label, missing, noSale: a.noSale + b.noSale };
    },
    /** Message clair pour un échec réseau ou un code HTTP. */
    friendlyError(status) {
      if (status === 0 || status == null) return 'Pas de connexion au jeu : vérifiez votre connexion internet.';
      if (status === 401) return 'Votre connexion au jeu a expiré : reconnectez-vous.';
      if (status === 403 || status === 429) return 'Le jeu trouve que ça va trop vite : l’extension patiente avant de reprendre.';
      if (status === 404) return 'Le jeu ne retrouve pas cet élément : il a peut-être changé son site.';
      if (status >= 500) return 'Le serveur du jeu a un souci en ce moment. Réessayez dans quelques minutes.';
      return 'Le jeu a répondu de façon inattendue. Réessayez dans un instant.';
    },
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = L;
  if (root.WMX) root.WMX.logic = L;
})(typeof window !== 'undefined' ? window : globalThis);
