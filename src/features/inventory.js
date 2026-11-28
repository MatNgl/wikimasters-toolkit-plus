// Inventaire : toute la collection en mémoire (≈ 6 000 cartes, GET /api/my-collection comme la page du jeu), valeur estimée,
// et le chargement des prix par rareté ou par étiquette (fenêtre « Charger les prix »). Partagé par la collection du jeu
// (collection-native.js) et le tableau de bord (dashboard.js). L'extension ne fait ici que LIRE.
(() => {
  const { el, sleep } = WMX.dom;
  const R = WMX.RARITIES;
  const RANK = { L: 5, UR: 4, SR: 3, R: 2, PC: 1, C: 0 };
  const TAG_PAGES_MAX = 1000; // garde-fou de refreshTagged : 50 000 cartes pour une seule étiquette
  const INV_TTL = 12 * 60 * 60 * 1000; // relecture complète (~500 requêtes) au plus toutes les 12 h : les étiquettes sont relues à la demande (syncTagged), la défausse et les mises en vente tiennent la copie à jour

  const S = {
    items: [], loading: false, loadedCount: 0, loadedAt: 0, started: false, gone: new Map(), ext: false, ver: 0, complete: false,
    priceRar: new Set(['L', 'UR', 'SR', 'R']), priceMode: 'rar', priceTags: new Set(), tagsTouched: false,
    addedAt: new Map(), // carte (ligne) -> heure d'arrivée dans la copie (upsertRows) : gardée si une relecture complète en cours ne l'a pas vue
    departAt: 0, // dernier départ d'une carte (mise en vente, défausse, vente), dans cet onglet ou un autre : voir loadInventory
  };
  const listeners = new Set();
  const emit = () => listeners.forEach((cb) => { try { cb(); } catch (_) { /* écouteur obsolète */ } });
  const bars = []; // barres de prix affichées (une par page qui en a une)
  let index = null; // clé « titre|rareté » -> carte

  const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const fmt = (n) => Math.round(n).toLocaleString('fr-FR');
  const price = (it) => WMX.prices.get(it.card_id, it.rarity);
  /** « Moy. — » = prix pas encore chargé ; « Sans vente » = chargé, mais aucune vente sur le marché pour cette rareté. */
  const priceText = (it) => {
    const p = price(it);
    if (p) return `Moy. ${fmt(p.avg)} W`;
    return WMX.prices.has(it.card_id) ? 'Sans vente' : 'Moy. —';
  };
  /**
   * Carte de la collection, en mémoire et en cache. `x` garde le reste de la ligne du jeu (catégorie, statistiques, lien…) : la vue étendue
   * de la Collection (collection-view.js) en refait une ligne identique à celle du jeu (toRow), affichée par la page du jeu elle-même.
   */
  const compact = (r) => ({
    id: r.id, card_id: r.card_id, title: r.card?.wikipedia_title || '?', rarity: WMX.normRarity(r.card?.rarity) || 'C',
    image: r.card?.hide_image || r.card?.nsfw_image ? '' : (r.card?.image_url || ''), lang: r.card?.lang || 'fr',
    count: r.count || 1, starred: !!r.starred, at: r.obtained_at || '',
    tags: (r.tags || []).map((t) => ({ id: t.id, name: t.name, color: t.color, user_id: t.user_id, created_at: t.created_at })),
    x: {
      cat: r.card?.category ?? '', rr: r.card?.rarity ?? '', atk: r.card?.atk, def: r.card?.def, qs: r.card?.q_score, pv: r.card?.pageviews,
      cc: r.card?.created_at, wu: r.card?.wikipedia_url, hide: !!r.card?.hide_image, nsfw: r.card?.nsfw_image, img: r.card?.image_url || '',
      uid: r.user_id, sh: !!r.is_shiny,
    },
  });
  /** Ligne au format du jeu (réponse de /api/my-collection), refaite depuis la copie : celle que la page du jeu affiche. */
  const toRow = (it) => {
    const x = it.x || {};
    const card = { id: it.card_id, atk: x.atk, def: x.def, lang: it.lang, rarity: x.rr || it.rarity, q_score: x.qs, category: x.cat, image_url: x.img || it.image,
      pageviews: x.pv, created_at: x.cc, hide_image: !!x.hide, wikipedia_url: x.wu, wikipedia_title: it.title };
    if (x.nsfw !== undefined) card.nsfw_image = x.nsfw;
    return { id: it.id, card, tags: it.tags.map((t) => ({ ...t })), count: it.count, card_id: it.card_id, starred: it.starred, user_id: x.uid, is_shiny: !!x.sh, obtained_at: it.at };
  };
  // Version du cache : 3 = lignes complètes (champ x). Un cache plus ancien sert toujours au reste de l'extension, mais pas à la vue étendue.
  const CACHE_V = 3;
  const saveCache = (complete) => WMX.store.set('invCacheV2', { t: Date.now(), full: S.loadedAt || 0, items: S.items, complete, v: S.ext ? CACHE_V : 2 }); // full : fin de la dernière relecture complète (t : dernier enregistrement) // v3 seulement si les lignes entières ont été lues
  const tagKey = (s) => String(s || '').trim().toLowerCase();
  const hasTag = (it, name) => it.tags.some((t) => tagKey(t.name) === tagKey(name));

  /**
   * Un chargement lancé AVANT le départ d'une carte (mise en vente, vente, défausse) peut la rendre encore présente : on la retire. S.gone garde la DATE de
   * chaque départ et `since` est le début de la lecture : un départ plus ancien est déjà pris en compte par cette lecture. Sans cela, une carte partie en vente
   * puis revenue invendue restait retirée à vie de l'inventaire (l'assistant ne la voyait plus, par exemple des Légendaires étiquetées, et mettait d'autres cartes en vente).
   */
  function withoutDiscarded(list, since = 0) {
    if (!S.gone.size) return list;
    const left = (id) => (S.gone.get(id) || []).filter((t) => t >= since).length;
    return list.map((it) => { const n = left(it.card_id); return n ? { ...it, count: it.count - n } : it; }).filter((it) => it.count > 0);
  }
  const setItems = (list) => { S.items = list; index = null; S.ver += 1; emit(); };

  /**
   * Une carte quitte la collection (mise en vente, défausse) : noté ici ET pour les autres onglets du jeu (l'assistant de vente tourne souvent dans
   * un autre onglet que la Collection). Pendant une relecture complète, ce départ décale d'un cran toutes les cartes qui suivent : la première
   * carte de la page suivante glisse dans la page déjà lue et serait sautée (d'où « 7 à 14 cartes manquantes » après chaque relecture, et une
   * nouvelle relecture complète en boucle). loadInventory relit alors la page précédente.
   */
  let departWrite = 0;
  function noteDeparture() {
    S.departAt = Date.now();
    if (Date.now() - departWrite > 1000) { departWrite = Date.now(); WMX.store.set('invDepartAt', S.departAt); }
  }
  WMX.onStorage?.((c) => { const v = Number(c.invDepartAt?.newValue) || 0; if (v > S.departAt) S.departAt = v; });

  /** Une page de la collection (tri alphabétique), un seul essai (et un second après un refus « trop vite ») : lignes, ou null. */
  async function readPage(p) {
    for (let t = 0; t < 2; t++) {
      const u = new URL('/api/my-collection', location.origin);
      u.searchParams.set('sort', 'name'); u.searchParams.set('page', String(p)); u.searchParams.set('stats', '0');
      let res = null;
      try { res = await fetch(u); } catch (_) { res = null; }
      if (res?.status === 429) { await sleep(4000); continue; }
      if (!res?.ok) return null;
      try { return (await res.json()).collection || []; } catch (_) { return null; }
    }
    return null;
  }

  async function loadInventory() {
    if (S.loading) return;
    S.loading = true;
    const startedAt = Date.now(); // début de la lecture : seuls les départs de cartes survenus depuis comptent
    const hadCache = S.items.length > 0; // avec un cache on garde l'affichage actuel jusqu'à la fin
    const byId = new Map();
    let blocks = 0;
    let fails = 0;
    let autoBlocks = 0;
    let complete = false; // vrai seulement si on atteint la dernière page (une réponse vide)
    let prevSent = 0; // heure d'envoi de la page précédente (lue avec succès)
    let rereads = 0;
    for (let p = 0; p < 2000 && WMX.alive(); p++) { // ~335 pages pour 16 700 cartes : large marge
      // Une carte est partie depuis l'envoi de la page précédente : les cartes suivantes ont reculé d'un cran, et la carte qui était à la limite des
      // pages lues est passée dans une page déjà lue (la précédente, ou celle d'avant si le jeu a calculé la précédente après le départ). On relit ces
      // deux pages (doublons sans effet), jusqu'à 3 fois si d'autres départs arrivent entre-temps.
      for (let k = 0; p > 0 && prevSent && S.departAt >= prevSent && k < 3; k++) {
        const sent = Date.now();
        let ok = true;
        for (const q of [p - 1, p - 2].filter((x) => x >= 0)) {
          const back = await readPage(q);
          if (!back) { ok = false; break; }
          for (const r of back) byId.set(r.id, compact(r));
          rereads += 1;
          await sleep(300);
        }
        if (!ok) break;
        prevSent = sent;
      }
      const sentAt = Date.now();
      const u = new URL('/api/my-collection', location.origin);
      u.searchParams.set('sort', 'name'); // tri alphabétique : ordre stable d'une page à l'autre
      u.searchParams.set('page', String(p));
      u.searchParams.set('stats', '0');
      let res;
      try { res = await fetch(u); } catch (_) { res = null; }
      if (res?.status === 429) { blocks += 1; await sleep((3 + blocks) * 1000); p -= 1; continue; }
      // Le jeu refuse un temps les lectures répétées (403 « automation_limit ») : pause de 30 s, puis la même page (jusqu'à 20 fois, ~10 min).
      if (res?.status === 403) {
        let code = '';
        try { code = (await res.clone().json())?.code || ''; } catch (_) { /* réponse illisible */ }
        if (code === 'automation_limit' && autoBlocks < 20) {
          autoBlocks += 1;
          if (autoBlocks === 1) WMX.journal?.add('Collection', `le jeu ralentit la lecture de la collection (« automatisation ») à la page ${p} : pause de 30 s puis reprise`, 'warn');
          await sleep(30000);
          p -= 1;
          continue;
        }
      }
      if (!res || !res.ok) { // erreur passagère du jeu (503…) : on réessaie la même page quelques fois avant d'abandonner
        fails += 1;
        if (fails > 6) { WMX.reportError?.('inventaire', res?.status ?? 0, `page ${p}`); break; }
        await sleep(2000 + fails * 2500);
        p -= 1;
        continue;
      }
      blocks = 0;
      fails = 0;
      const rows = (await res.json()).collection || [];
      if (!rows.length) { complete = true; break; }
      for (const r of rows) byId.set(r.id, compact(r));
      prevSent = sentAt;
      S.loadedCount = byId.size;
      if (!hadCache && !S.complete && p % 4 === 0) setItems(withoutDiscarded([...byId.values()], startedAt)); // premières pages montrées seulement sans copie complète
      else renderStatus();
      await sleep(500); // un peu plus lent : ~335 requêtes d'affilée font réagir la protection du jeu
    }
    S.loading = false;
    if (rereads) WMX.journal?.add('Collection', `relecture complète : ${rereads} page(s) relue(s) après le départ de cartes pendant la lecture (mises en vente, défausses)`);
    S.lastLoad = { ok: complete, at: Date.now(), read: byId.size }; // bandeau de la vue étendue : relecture allée au bout ou interrompue (jeu qui refuse, erreurs)
    if (complete) { S.loadedAt = Date.now(); S.ext = true; S.complete = true; } // AVANT setItems : ceux qui écoutent la copie (vue étendue) la voient complète
    // Cartes arrivées PENDANT la relecture (paquets, achats, échanges : ajoutées par la vue étendue) et absentes des pages déjà lues : gardées
    // (avant : la relecture remplaçait la copie par ses pages, et les cartes du jour disparaissaient jusqu'à la relecture suivante).
    if (complete) for (const it of S.items) if (!byId.has(it.id) && (S.addedAt.get(it.id) || 0) >= startedAt) byId.set(it.id, it);
    if (complete || !S.items.length) setItems(withoutDiscarded([...byId.values()], startedAt));
    // Une relecture complète lit ses pages pendant plusieurs minutes : une carte étiquetée entre-temps peut y apparaître sans son étiquette.
    // Les cartes étiquetées seront donc relues au prochain contrôle (syncTagged), même si leur nombre n'a pas changé.
    taggedSyncAt = 0;
    // Un chargement interrompu ne remplace pas un inventaire plus complet, et son cache est marqué incomplet (rechargé la prochaine fois).
    saveCache(complete || S.complete);
  }

  /**
   * Relecture légère des cartes qui portent certaines étiquettes (filtre natif du jeu : tag_id) : l'assistant de vente voit aussitôt les cartes étiquetées
   * ou désétiquetées depuis le dernier chargement complet (qui peut dater de 30 min), au lieu de travailler sur une copie périmée.
   * Renvoie false si c'est impossible (collection pas chargée, étiquette inconnue, jeu qui refuse) : le chargement complet prend alors le relais.
   */
  async function refreshTagged(names, knownIds = null) {
    if (!S.items.length) return false; // aussi pendant une relecture complète (qui dure plusieurs minutes) : les étiquettes demandées sont à jour tout de suite
    const wanted = [...new Set((names || []).map(tagKey).filter(Boolean))];
    if (!wanted.length) return false;
    const startedAt = Date.now();
    const ids = new Map(knownIds || []); // nom d'étiquette (minuscules) -> identifiant : donné par le contrôle du nombre de cartes, sinon appris sur les cartes déjà connues
    for (const it of S.items) for (const t of it.tags) if (t.id && wanted.includes(tagKey(t.name))) ids.set(tagKey(t.name), t.id);
    if (ids.size < wanted.length) return false;
    // TOUTES les pages de chaque étiquette, jusqu'à une page vide. Avant : 40 pages au plus (2 000 cartes) ; au-delà, les cartes non lues (fin de
    // l'alphabet) perdaient l'étiquette dans la copie et apparaissaient dans « Sans étiquette » (vue étendue, défausse). Une lecture incomplète
    // (refus, erreur, garde-fou atteint) ne change RIEN à la copie : on ne retire une étiquette qu'après avoir lu toutes ses cartes.
    const fetched = new Map();
    for (const tagId of ids.values()) {
      let done = false;
      let blocks = 0;
      for (let p = 0; p < TAG_PAGES_MAX; p++) {
        const u = new URL('/api/my-collection', location.origin);
        u.searchParams.set('sort', 'name'); u.searchParams.set('tag_id', tagId); u.searchParams.set('page', String(p)); u.searchParams.set('stats', '0');
        let res;
        try { res = await fetch(u); } catch (_) { return false; }
        if (res.status === 429 && blocks < 5) { blocks += 1; await sleep((3 + blocks) * 1000); p -= 1; continue; } // le jeu demande de ralentir : même page un peu plus tard
        if (!res.ok) return false;
        blocks = 0;
        const rows = (await res.json()).collection || [];
        if (!rows.length) { done = true; break; }
        for (const r of rows) fetched.set(r.id, compact(r));
        await sleep(250);
      }
      if (!done) return false;
    }
    const byId = new Map(S.items.map((it) => [it.id, it]));
    for (const [id, row] of fetched) byId.set(id, row); // cartes étiquetées : ajoutées ou mises à jour
    for (const it of S.items) { // cartes qui n'ont plus l'étiquette : on la leur retire
      if (!fetched.has(it.id) && it.tags.some((t) => wanted.includes(tagKey(t.name)))) byId.set(it.id, { ...it, tags: it.tags.filter((t) => !wanted.includes(tagKey(t.name))) });
    }
    setItems(withoutDiscarded([...byId.values()], startedAt)); // cartes fraîchement lues : seuls les départs survenus pendant cette lecture comptent
    saveSoon(); // copie enregistrée (avant : seulement en mémoire, perdue au rechargement)
    return true;
  }

  // Écriture du cache regroupée (la copie complète pèse plusieurs Mo) : au plus une toutes les 3 s.
  let saveT = null;
  // Aussi PENDANT une relecture complète : la copie affichée (celle d'avant la relecture, tenue à jour) est enregistrée avec ses changements
  // (nouvelles cartes, ventes, étiquettes). Avant, rien n'était enregistré avant la fin : une page fermée ou une extension rechargée en route
  // perdait ces changements, et la page suivante relançait toute la relecture.
  const saveSoon = () => { clearTimeout(saveT); saveT = setTimeout(() => { if (S.items.length) saveCache(S.complete); }, 3000); };

  const tagCounts = new Map(); // étiquette (minuscules) -> dernier nombre de cartes annoncé par le jeu (cardCount)
  const mismatch = new Map(); // étiquette (minuscules) -> { n : nombre du jeu, mine : nombre de la copie, since : vu depuis, readAt : relue à }
  let taggedSyncAt = 0;
  /**
   * Contrôle LÉGER, à chaque passe de l'assistant : UNE requête donne le nombre de cartes de chaque étiquette (tagOptions.cardCount du jeu), comparé au
   * nombre de cartes de la copie qui la portent. Égaux : rien à relire. Différents : les cartes de l'étiquette sont relues (toutes ses pages). Une petite
   * étiquette (500 cartes au plus) tout de suite ; une grande seulement si l'écart dure plus d'une minute : une mise en vente change le nombre du jeu un
   * instant avant la copie, et relire 70 pages à chaque passe (toutes les 45 s) faisait réagir la protection du jeu. Un écart qui reste le même après une
   * relecture (le jeu compte autrement) n'est pas relu en boucle : au plus une fois toutes les 30 min. Filet de sécurité : relecture complète des
   * étiquettes au moins une fois par heure (une carte peut changer d'étiquette sans changer le nombre). Renvoie true si on a relu.
   */
  async function syncTagged(names, { force = false } = {}) {
    const wanted = [...new Set((names || []).map(tagKey).filter(Boolean))];
    if (!wanted.length || !S.items.length) return false;
    let options;
    try {
      const u = new URL('/api/my-collection', location.origin);
      u.searchParams.set('sort', 'name'); u.searchParams.set('page', '0'); u.searchParams.set('stats', '1');
      const res = await fetch(u);
      if (!res.ok) return false;
      options = (await res.json()).tagOptions || [];
    } catch (_) { return false; }
    const ids = new Map();
    const due = [];
    const now = Date.now();
    for (const key of wanted) {
      const t = options.find((o) => tagKey(o.name) === key);
      if (!t) { tagCounts.delete(key); mismatch.delete(key); continue; }
      ids.set(key, t.id);
      tagCounts.set(key, t.cardCount);
      const mine = S.items.reduce((n, it) => n + (it.tags.some((x) => tagKey(x.name) === key) ? 1 : 0), 0);
      if (!Number.isFinite(t.cardCount) || mine === t.cardCount) { mismatch.delete(key); continue; }
      const m = mismatch.get(key);
      if (!m || m.n !== t.cardCount || m.mine !== mine) { mismatch.set(key, { n: t.cardCount, mine, since: now, readAt: m?.readAt || 0 }); if (t.cardCount <= 500) due.push(key); continue; }
      if (m.readAt && now - m.readAt < 30 * 60000) continue; // même écart qu'après la dernière relecture : pas de relecture en boucle
      if (now - m.since >= 60000) due.push(key);
    }
    const hourly = now - taggedSyncAt >= 60 * 60000;
    const list = force || hourly ? [...ids.keys()] : due;
    if (!list.length) return false;
    taggedSyncAt = now;
    const ok = await refreshTagged(list, new Map(list.map((k) => [k, ids.get(k)])));
    for (const key of list) { const m = mismatch.get(key); if (m) m.readAt = Date.now(); }
    return ok;
  }

  /**
   * Charge les préférences, puis l'inventaire en cache (affiché aussitôt) et, s'il est périmé, l'inventaire à jour.
   * Tous les appelants attendent le MÊME chargement : avant, un second appel rendait la main tout de suite, avant la lecture du cache ; la vue
   * étendue croyait alors la copie absente et relançait une lecture complète qui remplaçait la copie au fur et à mesure (450 cartes affichées).
   */
  function ensure() {
    if (!S.ensureP) S.ensureP = ensureOnce();
    return S.ensureP;
  }
  async function ensureOnce() {
    S.started = true;
    const prefs = await WMX.store.get('cplusPrefs', {});
    if (prefs.priceMode === 'tag') S.priceMode = 'tag';
    if (Array.isArray(prefs.priceRar)) S.priceRar = new Set(prefs.priceRar.filter((r) => R.includes(r)));
    if (Array.isArray(prefs.priceTags)) S.priceTags = new Set(prefs.priceTags);
    S.tagsTouched = !!prefs.tagsTouched;
    await WMX.prices.load();
    const cached = await WMX.store.get('invCacheV2', null);
    if (cached?.items?.length) {
      // Repères posés AVANT setItems : ceux qui écoutent la copie (vue étendue) la voient tout de suite complète.
      if (cached.complete) { S.loadedAt = cached.full || cached.t || 0; S.complete = true; } // âge de la copie : depuis la dernière relecture complète, pas le dernier enregistrement
      S.ext = (cached.v || 0) >= CACHE_V && !!cached.complete;
      setItems(withoutDiscarded(cached.items, cached.t || 0));
    }
    if (!cached || !cached.complete || Date.now() - (cached.full || cached.t) > INV_TTL) loadInventory(); // un cache sans « complete » est partiel : on recharge
  }

  const keyOf = (title, rarity) => `${norm(title)}|${rarity}`;
  /** Carte de l'inventaire correspondant à un titre et une rareté (tels qu'affichés par le jeu). */
  function find(title, rarity) {
    if (!index) { index = new Map(); for (const it of S.items) index.set(keyOf(it.title, it.rarity), it); }
    return index.get(keyOf(title, rarity)) || null;
  }
  /** Lignes d'une page de la collection du jeu (réponse de /api/my-collection) : permet de reconnaître les cartes avant la fin du chargement. */
  const pageRows = new Map();
  function learn(rows) {
    for (const r of rows || []) { const c = compact(r); pageRows.set(keyOf(c.title, c.rarity), c); }
  }
  const findAny = (title, rarity) => find(title, rarity) || pageRows.get(keyOf(title, rarity)) || null;

  // --- Événements de la file (favori, étiquette, défausse) : l'inventaire reste à jour sans rechargement ---------------
  window.addEventListener('wmx:fav', (e) => { for (const it of S.items) if (it.card_id === e.detail.card_id) it.starred = e.detail.starred; emit(); });
  window.addEventListener('wmx:tag', (e) => {
    const { card_id, tag, add } = e.detail;
    const known = S.items.flatMap((i) => i.tags).find((t) => tagKey(t.name) === tagKey(tag));
    for (const it of S.items) {
      if (it.card_id !== card_id) continue;
      it.tags = add ? (hasTag(it, tag) ? it.tags : [...it.tags, known || { id: tag, name: tag, color: null }]) : it.tags.filter((t) => tagKey(t.name) !== tagKey(tag));
    }
    emit();
  });
  // Un exemplaire parti (défausse, mise en vente) : UN exemplaire de moins pour cette carte (une ligne de la copie = un exemplaire ; avant, toutes
  // les lignes de la carte perdaient un exemplaire : un doublon disparaissait aussi). Si la réponse du jeu a déjà retiré la ligne exacte (vue
  // étendue : removeIds(…, { discarded: true })), rien de plus. Les départs sont regroupés : une défausse de 100 cartes envoie 100 événements, la
  // copie (≈ 20 000 cartes) est mise à jour et enregistrée UNE fois (l'enregistrer à chaque événement figeait la page plusieurs minutes).
  const relayGone = new Map(); // card_id -> [heures] des exemplaires déjà retirés par la réponse du jeu, pas encore annoncés par « wmx:discard » (valables 2 min)
  let goneFlush = null;
  /** Retire UN exemplaire de la carte, tout de suite (la suite du code relit l'inventaire aussitôt) ; écouteurs prévenus et copie enregistrée une fois. */
  function dropOne(cid) {
    const pre = (relayGone.get(cid) || []).filter((t) => Date.now() - t < 120000);
    if (pre.length) { pre.shift(); if (pre.length) relayGone.set(cid, pre); else relayGone.delete(cid); return; }
    relayGone.delete(cid);
    const i = S.items.findIndex((x) => x.card_id === cid && x.count > 0);
    if (i < 0) return;
    const it = S.items[i];
    if (it.count > 1) it.count -= 1; else S.items = [...S.items.slice(0, i), ...S.items.slice(i + 1)];
    index = null;
    if (!goneFlush) goneFlush = setTimeout(() => { goneFlush = null; S.ver += 1; emit(); if (!S.loading) saveSoon(); }, 0);
  }
  window.addEventListener('wmx:discard', (e) => {
    const cid = e.detail?.card_id;
    if (!cid) return;
    S.gone.set(cid, [...(S.gone.get(cid) || []), Date.now()]);
    noteDeparture();
    dropOne(cid);
  });

  function totals() {
    // priced : cartes avec une moyenne de vente ; loaded : cartes dont le prix a été chargé, y compris « sans vente » (aucune vente pour cette rareté).
    let value = 0, priced = 0, loaded = 0, copies = 0;
    const byR = Object.fromEntries(R.map((r) => [r, 0]));
    for (const it of S.items) {
      copies += it.count;
      const p = price(it);
      if (!p) { if (WMX.prices.has(it.card_id)) loaded += 1; continue; }
      priced += 1;
      loaded += 1;
      value += p.avg * it.count;
      byR[it.rarity] += p.avg * it.count;
    }
    return { value, priced, loaded, copies, byR, total: S.items.length };
  }

  // --- Barre de prix (état + bouton) --------------------------------------------------------------
  function renderStatus() {
    const t = totals();
    const st = WMX.prices.state();
    const noSale = S.items.filter((it) => WMX.prices.has(it.card_id) && !price(it)).length; // prix demandé, mais aucune vente pour cette rareté
    const loaded = t.priced + noSale; // cartes dont le prix est connu (moyenne existante ou « sans vente »)
    // Jauge : chargement en cours (fait / à faire), sinon part des cartes dont le prix est connu.
    const noItems = !S.items.length;
    const ratio = st.running && st.total ? st.done / st.total : (t.total ? loaded / t.total : 0);
    const state = noItems ? 'idle' : st.running ? (st.paused ? 'paused' : st.wait ? 'wait' : 'run') : 'idle';
    const label = noItems ? 'Collection' : st.running ? (st.paused ? 'Chargement des prix en pause' : st.wait ? 'Le jeu ralentit les demandes' : 'Chargement des prix') : 'Prix récupérés';
    const count = noItems ? (S.loading || S.started ? `${fmt(S.loadedCount)} cartes lues…` : 'non chargée')
      : st.running ? `${fmt(st.done)} / ${fmt(st.total)}` : `${fmt(loaded)} / ${fmt(t.total)}`;
    const runSub = [st.wait ? `nouvel essai dans ${st.wait} s (limite du jeu)` : '', st.failed ? `${fmt(st.failed)} à réessayer` : '', st.paused ? 'reprenez quand vous voulez' : ''].filter(Boolean).join(' · ');
    const sub = noItems ? (S.loading || S.started ? 'Lecture de la collection en cours' : '')
      : st.running ? (runSub || 'les moyennes arrivent au fil de l’eau')
        : [`dont ${fmt(noSale)} sans vente`, st.failed ? `${fmt(st.failed)} à réessayer` : ''].filter(Boolean).join(' · ');
    for (const b of bars) {
      if (!b.root.isConnected) continue;
      b.root.dataset.state = state;
      b.label.textContent = label;
      b.count.textContent = count;
      b.pct.textContent = noItems ? '' : `${Math.floor(ratio * 100)} %`;
      b.info.textContent = sub;
      b.bar.firstChild.style.width = `${Math.max(0, Math.min(100, ratio * 100))}%`;
      b.btn.textContent = st.running ? (st.paused ? '▶ Reprendre' : '❚❚ Pause') : 'Charger les prix…';
      b.btn.classList.toggle('wmx-btn--ghost', !!st.running);
      b.stop.hidden = !st.running;
      b.value.textContent = t.total ? fmt(t.value) : '—';
      b.valueSub.textContent = t.total ? `${fmt(t.priced)} carte${t.priced > 1 ? 's' : ''} évaluée${t.priced > 1 ? 's' : ''} sur ${fmt(t.total)}` : '';
      b.kpi.title = `Somme des moyennes du marché × exemplaires, pour les ${fmt(t.priced)} cartes dont le prix est chargé.`;
    }
  }

  /**
   * Barre de la Collection, en trois blocs : la valeur estimée en grand, la jauge des prix (pourcentage, état, détail), puis les actions
   * (charger, pause ou reprise, arrêt ; « Défausser… » est ajouté par collection-native.js dans .wmx-cp-pricehead).
   */
  function makePriceBar(cls = '') {
    const value = el('b', { class: 'wmx-pb-value' });
    const valueSub = el('small', { class: 'wmx-pb-valuesub' });
    const kpi = el('div', { class: 'wmx-pb-kpi' }, el('small', { class: 'wmx-pb-eyebrow' }, 'Valeur estimée'),
      el('div', { class: 'wmx-pb-amount' }, value, el('span', { class: 'wmx-pb-unit' }, 'W')), valueSub);
    const label = el('span', { class: 'wmx-pb-label' });
    const count = el('span', { class: 'wmx-pb-count' });
    const pct = el('span', { class: 'wmx-pb-pct' });
    const info = el('small', { class: 'wmx-pb-info' });
    const bar = el('div', { class: 'wmx-cp-bar', role: 'progressbar' }, el('i'));
    const prog = el('div', { class: 'wmx-pb-prog' }, el('div', { class: 'wmx-pb-proghead' }, label, count, el('span', { class: 'wmx-cp-pspacer' }), pct), bar, info);
    const btn = el('button', { class: 'wmx-btn', onclick: priceAction }, 'Charger les prix…');
    const stop = el('button', { class: 'wmx-btn wmx-btn--ghost wmx-pb-stop', hidden: '', onclick: () => WMX.prices.stop() }, '■ Arrêter');
    const root = el('div', { class: `wmx-cp-prices wmx-pb ${cls}` }, kpi, prog, el('div', { class: 'wmx-cp-pricehead' }, btn, stop));
    bars.push({ root, info, value, valueSub, kpi, label, count, pct, bar, btn, stop });
    renderStatus();
    return root;
  }

  // --- Chargement des prix par rareté ou par étiquette ---------------------------------------------
  const savePrefs = () => WMX.store.set('cplusPrefs', { priceMode: S.priceMode, priceRar: [...S.priceRar], priceTags: [...S.priceTags], tagsTouched: S.tagsTouched });
  const chip = (label, rgb, on, onToggle) => {
    const b = el('button', { class: 'wmx-chip2', 'aria-pressed': String(on), style: rgb ? `--rgb:${rgb}` : '' }, label);
    b.addEventListener('click', () => { const v = b.getAttribute('aria-pressed') !== 'true'; b.setAttribute('aria-pressed', String(v)); onToggle(v); });
    return b;
  };

  /** Cartes concernées par le choix (raretés ou étiquettes) et, parmi elles, celles dont le prix manque ou est périmé. */
  function pricePlan() {
    const byTag = S.priceMode === 'tag';
    const selected = byTag
      ? S.items.filter((it) => it.tags.some((t) => S.priceTags.has(t.id)))
      : S.items.filter((it) => S.priceRar.has(it.rarity));
    // Priorité : les prix jamais chargés ; l'actualisation (prix de plus de 24 h) n'a lieu qu'une fois tous passés une fois.
    const batch = WMX.logic.priceBatch(selected, (it) => WMX.prices.has(it.card_id), (it) => WMX.prices.fresh(it.card_id));
    const todo = batch.todo.slice().sort((a, b) => RANK[b.rarity] - RANK[a.rarity] || a.title.localeCompare(b.title, 'fr'));
    return { selected, todo, missing: batch.missing.length, stale: batch.stale.length, refresh: batch.refresh };
  }
  function startPriceLoad() {
    const { selected, todo } = pricePlan();
    if (!todo.length) return false;
    WMX.prices.start(todo, { base: selected.length - todo.length, total: selected.length });
    return true;
  }

  let priceModal = null;
  function openPriceModal() {
    if (priceModal) return;
    if (!S.tagsTouched && !S.priceTags.size) { // « vente » est cochée d'office la première fois
      const sale = S.items.flatMap((i) => i.tags).find((t) => /vente/i.test(t.name));
      if (sale) S.priceTags.add(sale.id);
    }
    const body = el('div', { class: 'wmx-pm-body' });
    const close = () => { back.remove(); priceModal = null; };
    const go = el('button', { class: 'wmx-btn', onclick: () => { if (startPriceLoad()) close(); } }, 'Charger');
    const back = el('div', { class: 'wmx-dlg-back', onmousedown: (e) => { if (e.target === back) close(); } },
      el('div', { class: 'wmx-dlg wmx-dlg--wide', role: 'dialog', 'aria-label': 'Charger les prix' },
        el('h3', {}, 'Charger les prix'),
        el('p', { class: 'wmx-dlg-note' }, 'Choisissez ce qu’il faut charger. Les prix jamais chargés passent en premier ; un prix déjà chargé n’est actualisé que sur votre demande, et seulement au bout de 24 h.'),
        body,
        el('div', { class: 'wmx-dlg-row' }, el('button', { class: 'wmx-btn wmx-btn--ghost', onclick: close }, 'Annuler'), go)));
    // Par choix : prix jamais chargés (priorité) ou, à défaut, prix de plus de 24 h.
    const missing = (list) => list.filter((it) => !WMX.prices.has(it.card_id)).length;
    const stale = (list) => list.filter((it) => WMX.prices.has(it.card_id) && !WMX.prices.fresh(it.card_id)).length;
    const count = (list) => { const m = missing(list); return m ? `${m} jamais chargé${m > 1 ? 's' : ''}` : (stale(list) ? `${stale(list)} à actualiser` : 'à jour'); };
    function render() {
      const mode = (m, label) => el('button', { class: 'wmx-chip2', 'aria-pressed': String(S.priceMode === m), onclick: () => { S.priceMode = m; savePrefs(); render(); } }, label);
      let chips;
      if (S.priceMode === 'rar') {
        chips = el('div', { class: 'wmx-pm-chips' }, ...R.map((r) => chip(`${r} · ${count(S.items.filter((i) => i.rarity === r))}`, WMX.RARITY_RGB[r], S.priceRar.has(r),
          (on) => { on ? S.priceRar.add(r) : S.priceRar.delete(r); savePrefs(); render(); })));
      } else {
        const counts = new Map();
        for (const it of S.items) for (const t of it.tags) { const e = counts.get(t.id) || { ...t, list: [] }; e.list.push(it); counts.set(t.id, e); }
        const tags = [...counts.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr'));
        chips = el('div', { class: 'wmx-pm-chips wmx-pm-tags' }, ...(tags.length ? tags.map((t) => chip(`${t.name} · ${count(t.list)}`, '', S.priceTags.has(t.id),
          (on) => { S.tagsTouched = true; on ? S.priceTags.add(t.id) : S.priceTags.delete(t.id); savePrefs(); render(); }))
          : [el('span', { class: 'wmx-cp-empty' }, 'Aucune étiquette dans la collection')]));
      }
      const { selected, todo, missing: nMissing, stale: nStale, refresh } = pricePlan();
      const mins = Math.max(1, Math.round((todo.length * 1.5) / 60));
      body.replaceChildren(
        el('div', { class: 'wmx-pm-seg' }, mode('rar', 'Par rareté'), mode('tag', 'Par étiquette')),
        chips,
        el('p', { class: 'wmx-pm-sum' }, !selected.length ? (S.priceMode === 'tag' ? 'Choisissez au moins une étiquette.' : 'Choisissez au moins une rareté.')
          : refresh ? `Tous les prix de ce choix ont été chargés au moins une fois. ${fmt(nStale)} ont plus de 24 h : à actualiser (environ ${mins} min, selon la réponse du jeu).`
          : todo.length ? `${fmt(nMissing)} prix jamais chargés${nStale ? ` (${fmt(nStale)} de plus de 24 h attendront que tout ait été chargé une fois)` : ''} · environ ${mins} min, selon la réponse du jeu.`
          : 'Tous les prix de ce choix sont à jour (moins de 24 h).'));
      go.textContent = todo.length ? (refresh ? `Actualiser ${fmt(todo.length)} prix` : `Charger ${fmt(todo.length)} prix`) : 'Charger';
      go.disabled = !todo.length;
    }
    priceModal = { render };
    document.body.append(back);
    render();
  }
  listeners.add(() => priceModal?.render());

  function priceAction() {
    const st = WMX.prices.state();
    if (st.running) { if (st.paused) WMX.prices.resume(); else WMX.prices.pause(); return; }
    ensure().then(openPriceModal);
  }

  let tick = null;
  WMX.prices.onProgress(() => {
    renderStatus();
    if (tick) return; // une mise à jour au plus toutes les 1,5 s, même pendant un chargement continu
    tick = setTimeout(() => { tick = null; emit(); }, 1500);
  });
  listeners.add(renderStatus);

  WMX.inventory = {
    ensure, renderStatus, items: () => S.items, find: findAny, learn, totals, price, priceText, fmt, makePriceBar, openPriceModal,
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    isLoading: () => S.loading,
    /** Cartes lues pendant le chargement en cours (première lecture : les nombres montent jusqu'à la fin). */
    loaded: () => S.loadedCount,
    /** Dernière relecture complète : { ok, at, read } (ok = allée jusqu'à la dernière page), ou null. */
    lastLoad: () => S.lastLoad || null,
    /** Âge (ms) de la dernière lecture complète de la collection ; `reload` la relit en arrière-plan (sans vider l'affichage). */
    age: () => (S.loadedAt ? Date.now() - S.loadedAt : Infinity),
    reload: () => loadInventory(),
    refreshTagged, syncTagged,
    // --- Vue étendue de la Collection (collection-view.js) ---
    /** Copie complète, avec les lignes entières du jeu : la vue étendue peut s'en servir. */
    extReady: () => S.ext && S.complete && S.items.length > 0, // pendant une relecture, la copie précédente (complète) continue de servir
    /** Numéro qui change à chaque modification de la copie (tri et filtres de la vue étendue recalculés seulement alors). */
    version: () => S.ver,
    toRow,
    /** Cache d'avant la version 3 (sans les lignes entières) : relecture complète en arrière-plan, une seule fois. */
    upgrade() { if (!S.ext && !S.loading) loadInventory(); },
    /** Cartes reçues (paquets, achats, échanges…) lues dans une réponse du jeu : ajoutées ou mises à jour. Rend le nombre de nouvelles cartes. */
    upsertRows(rows) {
      if (!rows?.length) return 0;
      const byId = new Map(S.items.map((it) => [it.id, it]));
      let added = 0;
      for (const r of rows) { if (!r?.id) continue; if (!byId.has(r.id)) { added += 1; S.addedAt.set(r.id, Date.now()); } byId.set(r.id, compact(r)); }
      setItems([...byId.values()]);
      saveSoon();
      return added;
    },
    /** Cartes défaussées (identifiants de ligne) : retirées de la copie. */
    removeIds(ids, { discarded = false } = {}) {
      const gone = new Set(ids || []);
      if (!gone.size) return 0;
      noteDeparture(); // cartes défaussées ou en vente : une relecture complète en cours relit la page précédente
      // Défausse vue dans la réponse du jeu (lignes exactes) : l'annonce « wmx:discard » qui suit pour ces cartes ne retire rien de plus.
      if (discarded) for (const it of S.items) if (gone.has(it.id)) relayGone.set(it.card_id, [...(relayGone.get(it.card_id) || []), Date.now()]);
      const before = S.items.length;
      setItems(S.items.filter((it) => !gone.has(it.id)));
      saveSoon();
      return before - S.items.length;
    },
    /** Modifie des cartes (identifiants de ligne) : favori, étiquettes… */
    patch(ids, fn) {
      const set = new Set(ids || []);
      let n = 0;
      for (const it of S.items) if (set.has(it.id)) { fn(it); n += 1; }
      if (n) { index = null; S.ver += 1; emit(); saveSoon(); }
      return n;
    },
    /** Dernier nombre de cartes annoncé par le jeu pour une étiquette (null tant qu'il n'a pas été lu). */
    tagCount: (name) => tagCounts.get(tagKey(name)) ?? null,
  };
})();
