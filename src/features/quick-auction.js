// Enchère rapide (bouton ⚡ de la collection du jeu) : un clic met la carte en FILE D'ATTENTE ; la file se traite en arrière-plan,
// une carte après l'autre, même si vous changez de page, ouvrez une fiche ou changiez d'écran. Chaque carte est mise aux
// enchères avec le prix de départ calculé (moyenne du marché ± pourcentage, mode prudent optionnel) et la durée choisie
// dans les paramètres. Recliquer sur ⚡ retire la carte de la file, ou annule l'enchère si elle est déjà en vente.
// Tout passe par le formulaire et les boutons du jeu, pilotés comme le ferait l'utilisateur dans un cadre invisible :
// l'extension n'invente aucun appel. La file est mémorisée : elle reprend si la page est rechargée.
(() => {
  const { el, sleep, waitFor } = WMX.dom;
  const LABELS = { '10min': '10 min', '30min': '30 min', '1h': '1 h', '3h': '3 h', '6h': '6 h', '12h': '12 h' };
  const MINUTES = { '10 min': 10, '30 min': 30, '1 h': 60, '3 h': 180, '6 h': 360, '12 h': 720 };
  // Le jeu refuse la mise en vente (403/429, « trop de requêtes automatisées ») : pauses successives de 5 min, 7 min 30 puis 10 min (palier maximum)
  // à chaque refus d'affilée, sans bloquer l'utilisateur plus qu'il ne faut ; retour au premier palier dès qu'une mise en vente passe.
  const BLOCK_STEPS = [5 * 60000, 7.5 * 60000, 10 * 60000];
  const S = { fav: new Map(), selling: new Map(), notOwned: new Set(), max: 10, queue: [], current: null, running: false, hold: false, step: false, batch: { done: 0, total: 0, ok: 0, failed: [] } };
  const listeners = new Set();
  const resultListeners = new Set(); // (op, résultat) après chaque opération de la file : l'assistant de vente en tire ses écarts
  const notify = () => listeners.forEach((cb) => { try { cb(); } catch (_) { /* écouteur obsolète */ } });
  const slim = (it) => ({ card_id: it.card_id, title: it.title, rarity: it.rarity, starred: !!it.starred, tag: it.tag, add: it.add, want: it.want, cap: it.cap });
  const isAuctionOp = (o) => o.type === 'launch' || o.type === 'cancel';
  // L'opération en cours n'est PAS réécrite dans le stockage : un autre onglet ne peut pas la reprendre (pas de doublon).
  let pending = Promise.resolve(); // dernière écriture de la file : « claim » l'attend, sinon une opération juste ajoutée paraîtrait absente du stockage
  const persist = () => { pending = WMX.store.set('quickQueue', S.queue.filter((o) => o !== S.current).map((o) => ({ id: o.id, type: o.type, item: o.item }))); return pending; };
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
  const withLock = (name, fn) => WMX.lock(name, fn); // verrou entre onglets (compatible Firefox : voir namespace.js)
  /**
   * Plusieurs onglets peuvent avoir copié la même file : avant d'exécuter une opération, on la « réclame » dans le stockage
   * partagé, sous verrou. Si un autre onglet l'a déjà prise (ou traitée), on passe : jamais deux fois la même opération.
   */
  const claim = (op) => withLock('wmx-queue', async () => {
    await pending;
    const stored = await WMX.store.get('quickQueue', []);
    const i = stored.findIndex((x) => x.id === op.id);
    if (i < 0) return false;
    stored.splice(i, 1);
    await WMX.store.set('quickQueue', stored);
    return true;
  });

  const HIGH = new Set(['SR', 'UR', 'L']); // raretés jamais mises en vente au prix par défaut, faute de moyenne
  const cfg = () => ({ noSale: Math.max(1, Math.round(Number(WMX.settings?.quickNoSalePrice) || 10)), pct: Number.isFinite(Number(WMX.settings?.quickPct)) ? Number(WMX.settings.quickPct) : -10, dur: LABELS[WMX.settings?.quickDuration] || '1 h', prudent: !!WMX.settings?.quickPrudent });

  /** Prix de départ : moyenne ± pourcentage (−10 = 10 % sous la moyenne), plafonné à 1,2 × dernière vente en mode prudent, arrondi, 1 W minimum. */
  function startPrice(p) {
    const c = cfg();
    let v = p.avg * (1 + c.pct / 100);
    if (c.prudent && p.last) v = Math.min(v, p.last * 1.2);
    return Math.max(1, Math.round(v));
  }

  /** Mes enchères en cours, d'après le même appel que la page Marché (champ `selling`). */
  async function refresh() {
    try {
      const u = new URL('/api/marketplace', location.origin);
      u.searchParams.set('page', '1'); u.searchParams.set('limit', '50'); u.searchParams.set('sort', 'recent'); u.searchParams.set('mine', '1');
      const res = await fetch(u);
      if (!res.ok) return false;
      const j = await res.json();
      S.max = j.maxConcurrentAuctions || 10;
      S.selling = new Map((j.selling || []).filter((a) => a.status === 'active').map((a) => [a.card_id, a]));
      // Le jeu indique, sur chaque enchère de l'historique, si la carte est TOUJOURS possédée (`owned`) : une carte vendue ne l'est plus.
      // La liste de l'inventaire en mémoire peut dater d'avant la vente, celle-ci non.
      const owned = new Map();
      for (const a of [...(j.selling || []), ...(j.history || [])]) if (typeof a.owned === 'boolean') owned.set(a.card_id, owned.get(a.card_id) || a.owned);
      S.notOwned = new Set([...owned].filter(([, o]) => !o).map(([id]) => id));
      notify();
      return true;
    } catch (_) { return false; /* réseau : on garde l'état précédent */ }
  }

  function setNumber(w, input, v) {
    const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value').set;
    setter.call(input, String(v));
    input.dispatchEvent(new w.Event('input', { bubbles: true }));
    input.dispatchEvent(new w.Event('change', { bubbles: true }));
  }

  const fixedAncestor = (w, e) => {
    let m = e;
    while (m && w.getComputedStyle(m).position !== 'fixed') m = m.parentElement;
    return m;
  };

  const SHEET_ERRORS = {
    frame: 'la fiche de la carte n’a pas pu s’ouvrir (le jeu est peut-être lent)',
    notfound: 'le jeu ne retrouve pas cette carte dans votre collection',
    nosheet: 'la fiche de la carte ne s’est pas ouverte',
  };

  /** Ouvre la fiche (cachée), le formulaire d'enchère, saisit le prix et la durée, puis lance. */
  async function driveForm(item, price, dur) {
    const r = await WMX.sheet.openInFrame({ id: item.card_id, wikipedia_title: item.title, rarity: item.rarity }, 'work');
    if (r.error) return { error: SHEET_ERRORS[r.error], ...(r.error === 'notfound' ? { gone: true, fatal: true } : {}) }; // introuvable : inutile de réessayer
    const { d, w, root } = r;
    try {
      const open = [...root.querySelectorAll('button')].find((b) => /Mettre aux enchères/i.test(b.textContent));
      if (!open || open.disabled) return { error: 'le jeu ne permet pas de vendre cette carte (déjà en vente, en favori ou dans un échange ?)', fatal: true };
      open.click();
      const launch = await waitFor(() => [...d.querySelectorAll('button')].find((b) => /Lancer l.enchère/i.test(b.textContent)), 8000, 120);
      if (!launch) return { error: 'le formulaire de mise en vente ne s’est pas ouvert' };
      const form = fixedAncestor(w, launch) || d.body;
      const input = form.querySelector('input[aria-label="Mise de départ"], input[type=number]');
      if (!input) return { error: 'le jeu a changé son formulaire de mise en vente (le prix de départ n’est plus trouvé)' };
      setNumber(w, input, price);
      [...form.querySelectorAll('button')].find((b) => b.textContent.trim() === dur)?.click();
      await sleep(250);
      if (Number(input.value) !== price) return { error: 'le prix n’a pas pu être saisi dans le formulaire' };
      // Réponse du serveur aux requêtes d'écriture du cadre (notée par frame-hook.js) : dit si le jeu a refusé la création.
      const net = () => { try { return d.documentElement.dataset.wmxNet || ''; } catch (_) { return ''; } };
      const refused = () => /\/api\/marketplace → (403|429|réseau)/.test(net()); // le jeu bloque les requêtes (403/429) ou coupe la connexion
      // Refus du jeu. Si c'est une vérification humaine, le jeu l'affiche dans ce cadre (normalement invisible) : on le montre à la personne, qui la fait
      // sans quitter la page, puis la mise en vente est retentée (`verified`). Sinon (ou si rien ne s'affiche), pause progressive de l'appelant.
      const blocked = async () => {
        const tech = net().split(' ; ').pop();
        const human = /human_verification|anti-?bot/i.test(tech);
        const base = { error: `le jeu refuse la mise en vente (${tech})`, tech, blocked: true, fatal: true, human };
        if (!human || !WMX.askHumanCheck) return base;
        const v = await WMX.askHumanCheck('work', d);
        return v === 'done' ? { ...base, verified: true, blocked: false, fatal: false } : { ...base, humanResult: v };
      };
      try { d.dispatchEvent(new Event('wmx-net-reset')); } catch (_) { /* cadre libéré */ }
      launch.click();
      const closed = await waitFor(() => !/Lancer l.enchère/i.test(d.body.innerText) || refused(), 9000, 150);
      if (refused()) { await sleep(600); return await blocked(); } // le temps de lire la réponse du serveur (message, en-têtes)
      if (!closed) return { error: 'le jeu n’a pas confirmé la mise en vente' };
      // Après une mise en vente réussie, le jeu ouvre la page de l'enchère créée dans le cadre : c'est le signe le plus sûr.
      const where = () => { try { return w.location.pathname; } catch (_) { return '?'; } };
      const navigated = await waitFor(() => (/^\/marketplace\/[0-9a-f-]{8,}/i.test(where()) ? 'nav' : refused() ? 'refused' : ''), 4000, 150);
      if (navigated === 'refused') { await sleep(600); return await blocked(); }
      if (navigated) return { ok: true, where: net() ? `réponse du jeu : ${net()}` : '' };
      // Formulaire refermé sans que le jeu ouvre l'enchère : on garde de quoi comprendre (page du cadre, requête du jeu, message affiché).
      let msg = '';
      try { msg = (d.querySelector('[role="alert"], [role="status"], [data-sonner-toast], [class*="toast" i]')?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 120); } catch (_) { /* cadre libéré */ }
      return { ok: true, where: `page du cadre ${where()}${net() ? ` · réponse du jeu : ${net()}` : ' · aucune requête d’écriture vue'}${msg ? ` · message du jeu « ${msg} »` : ''}` };
    } finally {
      WMX.sheet.closeSheet('work');
    }
  }

  // Pages d'annulation préchargées : le clic d'annulation est alors presque instantané. Libérées après 15 min.
  const warm = new Map(); // id de l'enchère -> cadre

  function prewarm(auction) {
    if (!auction || warm.has(auction.id)) return;
    for (const [oldId, oldFrame] of warm) { oldFrame.remove(); warm.delete(oldId); } // une seule page préchargée : la dernière enchère
    const f = el('iframe', { class: 'wmx-sheet-frame', src: `/marketplace/${auction.id}#wmx-auto`, title: 'Annulation', tabindex: '-1' });
    document.body.append(f);
    warm.set(auction.id, f);
    setTimeout(() => { if (warm.get(auction.id) === f) { f.remove(); warm.delete(auction.id); } }, 15 * 60000);
  }

  /** Annule une enchère depuis sa page de détail ; la confirmation du jeu est validée par frame-hook.js (adresse #wmx-auto). */
  async function cancelAuction(auction, waitMs = 90000, settled = null) {
    const f = warm.get(auction.id) || el('iframe', { class: 'wmx-sheet-frame', src: `/marketplace/${auction.id}#wmx-auto`, title: 'Annulation', tabindex: '-1' });
    if (!f.isConnected) document.body.append(f);
    try {
      const find = (re) => { try { return [...f.contentDocument.querySelectorAll('button')].find((b) => re.test(b.textContent)); } catch (_) { return null; } };
      const btn = await waitFor(() => find(/Annuler et récupérer/i), waitMs, 300);
      if (!btn) return { error: 'le bouton d’annulation n’est pas disponible (enchère déjà misée par quelqu’un ou terminée ?)' };
      btn.click();
      const confirm = await waitFor(() => find(/^(Confirmer|Oui|Valider|Annuler la vente|Annuler l.enchère)/i), 2000, 120);
      confirm?.click();
      // Le cadre doit rester ouvert tant que le jeu n'a pas enregistré l'annulation : le fermer trop tôt coupe la requête en cours
      // (serveur lent : plusieurs secondes). On guette la disparition du bouton ou, toutes les 4 s, l'état réel de l'enchère.
      const t0 = Date.now();
      for (let n = 0; Date.now() - t0 < 40000; n++) {
        await sleep(600);
        if (!find(/Annuler et récupérer/i)) break;
        if (settled && n % 6 === 5 && (await settled()) === true) break;
      }
      return { ok: true };
    } finally {
      await sleep(500);
      f.remove();
      warm.delete(auction.id);
    }
  }

  // --- Traitement d'un élément de la file ------------------------------------------------------
  async function doLaunch(item) {
    const c = cfg();
    await refresh();
    if (S.selling.has(item.card_id)) return { skipped: true };
    if (S.selling.size >= S.max) return { limit: true };
    let p = WMX.prices.get(item.card_id, item.rarity);
    // Prix de départ calculé sur une moyenne À JOUR : jamais chargée ou de plus de 24 h, elle est relue avant la mise en vente (⚡ et assistant).
    if (!p || !WMX.prices.fresh(item.card_id)) { await WMX.prices.fetchOne(item.card_id); p = WMX.prices.get(item.card_id, item.rarity) || p; }
    // Aucune vente sur le marché pour cette rareté (prix bien chargé, mais sans moyenne) : prix de départ par défaut (réglage, 10 W).
    // Si le prix n'a simplement pas pu être chargé (réseau), on n'invente rien : nouvel essai plus tard.
    if (!p && !WMX.prices.has(item.card_id)) return { error: 'le prix de la carte n’a pas pu être chargé (le jeu est lent) : réessayez dans un instant' };
    // Garde-fou : une super rare, ultra rare ou légendaire sans aucune vente connue n'est JAMAIS mise en vente au prix par défaut (10 W).
    if (!p && HIGH.has(item.rarity)) return { noPrice: true, error: `aucune vente connue pour cette carte en ${item.rarity} : pas de mise en vente au prix par défaut (${c.noSale} W). Mettez-la en vente vous-même, au prix voulu.` };
    const price = p ? startPrice(p) : c.noSale;
    if (item.cap && price > item.cap) return { capped: true, error: `le prix de départ serait de ${price} W, au-dessus de votre plafond de ${item.cap} W` };
    const attempt = async () => {
      try { return await driveForm(item, price, c.dur); } catch (e) { console.warn('[WMX] enchère', item.title, e); return { error: 'problème inattendu pendant la mise en vente (réessayez)', tech: `${e?.name || 'Erreur'} : ${e?.message || e}` }; }
    };
    let res = await attempt();
    if (res.verified) { // la personne a fait la vérification du jeu : il a peut-être relancé la mise en vente lui-même, sinon on la retente aussitôt (sans pause)
      WMX.gameBlockN = 0; WMX.gameBlockedUntil = 0;
      WMX.store.set('gameBlockN', 0); WMX.store.set('gameBlockedUntil', 0);
      WMX.dismissNote?.('game-block'); WMX.dismissNote?.('game-notice');
      await sleep(2500);
      if ((await refresh()) && S.selling.has(item.card_id)) return { ok: true, price };
      res = await attempt();
    }
    // « Carte introuvable » peut venir d'un cadre resté ouvert trop longtemps : un nouvel essai avec un cadre neuf avant de conclure qu'elle a disparu.
    if (res.gone) { WMX.releaseCardSheets?.('work'); await sleep(1500); res = await attempt(); }
    else if (!res.ok && !res.fatal) { await sleep(3000); res = await attempt(); } // un nouvel essai (le cadre est remis sur la collection)
    if (res.blocked) { // le jeu refuse (403/429) : insister prolongerait le blocage ; tout se met en pause (prix compris)
      // Recul progressif : 5 min, puis 7 min 30, puis 10 min tant que le jeu refuse. Le compteur repart de zéro dès qu'une mise en vente passe.
      const n = (WMX.gameBlockN || 0) + 1;
      const pause = BLOCK_STEPS[Math.min(n, BLOCK_STEPS.length) - 1];
      WMX.gameBlockN = n;
      WMX.store.set('gameBlockN', n);
      WMX.gameBlockedUntil = Date.now() + pause;
      WMX.store.set('gameBlockedUntil', WMX.gameBlockedUntil); // partagé entre les onglets et gardé après un rechargement de la page
      WMX.releaseCardSheets?.('work');
      // Alerte rouge persistante, en clair : de quoi s'agit-il et que faire (la croix la ferme ; le bouton relance après une vérification).
      const why = WMX.explainRefusal?.(res.error);
      const at = new Date(WMX.gameBlockedUntil).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      console.warn('[WMX] refus du jeu :', res.tech || res.error);
      if (why) {
        WMX.notify?.({ kind: 'alert', key: 'game-block', title: why.title, hint: why.hint, text: `${why.text} Prochain essai de l’assistant vers ${at}.`, action: {
          label: 'C’est fait : reprendre maintenant',
          onClick: () => {
            WMX.gameBlockedUntil = 0; WMX.gameBlockN = 0;
            WMX.store.set('gameBlockedUntil', 0); WMX.store.set('gameBlockN', 0);
            WMX.autoSell?.runNow?.();
          } } });
      }
      return { error: `${why?.short || 'le jeu refuse la mise en vente'} : pause de ${Math.floor(pause / 60000)} min${pause % 60000 ? ` ${(pause % 60000) / 1000} s` : ''} (refus n° ${n})`, tech: res.tech, blocked: true };
    }
    if (!res.ok) return { error: res.error, gone: !!res.gone };
    // Le serveur du jeu peut mettre quelques secondes à enregistrer l'enchère : on vérifie jusqu'à 6 fois avant de conclure à un échec.
    let read = false; // « Mes ventes » a-t-elle pu être lue au moins une fois ?
    for (let t = 0; t < 6; t++) {
      await sleep(t ? 2500 : 600);
      if (await refresh()) read = true;
      if (S.selling.has(item.card_id)) {
        if (WMX.gameBlockN) { // le jeu accepte de nouveau : la pause repart de sa valeur de base
          WMX.gameBlockN = 0; WMX.store.set('gameBlockN', 0);
          WMX.dismissNote?.('game-block');
          WMX.notify?.({ kind: 'ok', key: 'game-ok', text: 'Le jeu accepte de nouveau les mises en vente : l’assistant reprend.' });
        }
        return { ok: true, price };
      }
    }
    // Le jeu a répondu « 201 Créée » à la mise en vente : elle existe, « Mes ventes » est seulement en retard. Ce n'est pas un échec (avant : échec + pause de l'assistant).
    if (/POST \/api\/marketplace → 201/.test(res.where || '')) return { ok: true, price, late: true };
    WMX.releaseCardSheets?.('work'); // le prochain essai repart d'un cadre neuf (une session de cadre périmée ferait échouer toutes les suivantes)
    return { unconfirmed: true, tech: res.where || '', error: read ? 'le jeu n’a pas confirmé la mise en vente (vérifiez « Mes ventes » dans le Marché)' : 'je n’arrive pas à relire « Mes ventes » : le jeu ne répond pas' };
  }

  async function doCancel(item) {
    await refresh();
    const a = S.selling.get(item.card_id);
    if (!a) return { skipped: true };
    // Le serveur du jeu peut répondre par une erreur 503 quand il est surchargé : jusqu'à 3 essais espacés avant d'abandonner.
    // État réel de l'enchère (la liste peut être en retard) : une enchère qui n'est plus « active » est bien annulée.
    const stillActive = async () => {
      try {
        const res = await fetch(`/api/marketplace/${a.id}`, { cache: 'no-store' });
        const st = (await res.json())?.auction?.status;
        return st ? st === 'active' : null;
      } catch (_) { return null; }
    };
    for (let t = 0; t < 3; t++) {
      const res = await cancelAuction(a, t ? 20000 : 90000, async () => (await stillActive()) === false);
      if (!res.ok) { if ((await stillActive()) === false) { await refresh(); return { ok: true }; } return { error: res.error }; }
      await sleep(800 + t * 4000);
      await refresh();
      if (!S.selling.has(item.card_id) || (await stillActive()) === false) return { ok: true };
    }
    // Serveur très lent : l'annulation peut être enregistrée après nos essais (vu sur Maxime Colin) → on guette encore ~45 s avant de conclure.
    for (let t = 0; t < 9; t++) {
      await sleep(5000);
      if ((await stillActive()) === false) { await refresh(); return { ok: true }; }
    }
    return { error: 'le jeu n’a pas annulé la vente (il est peut-être surchargé, ou quelqu’un a déjà misé) : réessayez plus tard' };
  }

  /** Pose ou retire le favori en cliquant l'étoile de la fiche du jeu (cadre invisible), comme l'utilisateur. */
  async function doFavorite(item) {
    const r = await WMX.sheet.exclusive(() => WMX.sheet.openInFrame({ id: item.card_id, wikipedia_title: item.title, rarity: item.rarity }, 'work'), 'work');
    if (r.error) return { error: SHEET_ERRORS[r.error] };
    const { root } = r;
    try {
      const star = [...root.querySelectorAll('button')].find((b) => /favoris/i.test(b.getAttribute('aria-label') || ''));
      if (!star) return { error: 'le jeu a changé l’étoile des favoris (introuvable sur la fiche)' };
      const before = star.getAttribute('aria-label');
      const wasStarred = !/^ajouter/i.test(before);
      if ((item.want === 'on' && wasStarred) || (item.want === 'off' && !wasStarred)) return { ok: true }; // déjà dans l'état voulu
      star.click();
      await waitFor(() => star.getAttribute('aria-label') !== before, 5000, 120);
      const starred = !wasStarred;
      S.fav.set(item.card_id, starred);
      window.dispatchEvent(new CustomEvent('wmx:fav', { detail: { card_id: item.card_id, starred } }));
      return { ok: true };
    } finally {
      WMX.sheet.closeSheet('work');
    }
  }

  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();

  /** Ajoute (item.add) ou retire l'étiquette item.tag d'une carte, avec le champ « Ajouter une étiquette… » de la fiche du jeu. */
  async function doTag(item) {
    const r = await WMX.sheet.exclusive(() => WMX.sheet.openInFrame({ id: item.card_id, wikipedia_title: item.title, rarity: item.rarity }, 'work'), 'work');
    if (r.error) return { error: SHEET_ERRORS[r.error] };
    const { root, d, w } = r;
    try {
      const want = norm(item.tag);
      const chipBtn = () => [...root.querySelectorAll('button')].find((b) => norm(b.getAttribute('aria-label')) === norm(`Retirer l'étiquette ${item.tag}`) || norm(b.getAttribute('aria-label')) === norm(`Retirer l’étiquette ${item.tag}`));
      if (!item.add) {
        const b = chipBtn();
        if (!b) return { ok: true }; // la carte n'a déjà plus cette étiquette
        b.click();
        if (!(await waitFor(() => !chipBtn(), 6000, 150))) return { error: `l’étiquette « ${item.tag} » n’a pas été retirée` };
      } else {
        if (chipBtn()) return { ok: true }; // déjà étiquetée
        const input = root.querySelector('input[placeholder^="Ajouter une étiquette"]');
        if (!input) return { error: 'le jeu a changé le champ « Ajouter une étiquette » (introuvable sur la fiche)' };
        input.focus();
        setNumber(w, input, item.tag);
        // On ne choisit JAMAIS « Créer… » : seulement l'étiquette existante portant exactement ce nom.
        const opt = await waitFor(() => [...d.querySelectorAll('li[role=option] button')].find((b) => norm(b.textContent) === want), 6000, 150);
        if (!opt) { setNumber(w, input, ''); return { error: `le jeu ne propose pas l’étiquette « ${item.tag} » (vérifiez son nom)` }; }
        opt.click();
        if (!(await waitFor(() => chipBtn(), 6000, 150))) return { error: `l’étiquette « ${item.tag} » n’a pas été ajoutée` };
      }
      window.dispatchEvent(new CustomEvent('wmx:tag', { detail: { card_id: item.card_id, tag: item.tag, add: !!item.add } }));
      return { ok: true };
    } finally {
      WMX.sheet.closeSheet('work');
    }
  }

  // --- Pastille de progression (visible sur toutes les pages) -----------------------------------
  const OP_LABEL = { launch: 'Mise en vente', cancel: 'Annulation', favorite: 'Favori', tag: 'Étiquette' };
  const opLabel = (op) => (op.type === 'tag' ? `Étiquette « ${op.item.tag} » ${op.item.add ? '+' : '−'}` : op.type === 'favorite' && op.item.want ? (op.item.want === 'on' ? 'Mise en favori' : 'Retrait du favori') : OP_LABEL[op.type]);

  /** Retire UNE opération en attente de la file (celle en cours de traitement ne peut pas être interrompue). */
  function removeOp(op) {
    if (op === S.current) return;
    S.queue = S.queue.filter((o) => o !== op);
    S.batch.total = Math.max(S.batch.done, S.batch.total - 1);
    persist(); notify(); updateChip();
  }

  /**
   * Pastille de la file : discrète dans le coin tant qu'on ne la survole pas ; au survol elle s'ouvre sur la liste des opérations
   * (en cours / en attente) avec de quoi retirer chacune, ou vider la file. Elle se referme quand la souris en sort.
   */
  function updateChip() {
    let c = document.querySelector('.wmx-qchip');
    const bids = WMX.auctions?.queued?.() || []; // surenchères en cours / en attente (file des mises, cliquées vite dans le Marché)
    if (!S.queue.length && !S.running && !bids.length) { c?.remove(); return; }
    if (!c) {
      c = el('div', { class: 'wmx-qchip' },
        el('div', { class: 'wmx-qbar' }, el('span', { class: 'wmx-qtext' }), el('button', { class: 'wmx-qclear', onclick: clearQueue }, 'Vider la file')),
        el('div', { class: 'wmx-qlist' }, el('div', { class: 'wmx-qrows' })));
      document.body.append(c);
    }
    const cur = S.current ? ` · ${(OP_LABEL[S.current.type] || '').toLowerCase()} : ${S.current.item.title}` : '';
    const bidText = bids.length ? `${bids.length} surenchère${bids.length > 1 ? 's' : ''}` : '';
    c.querySelector('.wmx-qtext').textContent = S.queue.length || S.running ? `⚡ File ${S.batch.done}/${S.batch.total}${cur}${bidText ? ` · ${bidText}` : ''}` : `⚡ ${bidText}${bids[0]?.current ? ` · en cours : ${bids[0].title}` : ''}`;
    const bidRows = bids.map((b) => el('div', { class: `wmx-qrow${b.current ? ' cur' : ''}` },
      el('b', { style: `color:rgb(${WMX.RARITY_RGB?.[b.rarity] || '200 200 200'})` }, b.rarity || ''),
      el('span', { class: 'wmx-qt', title: b.title }, b.title),
      el('small', {}, `Surenchère${b.current ? ' · en cours' : ''}`),
      b.current ? el('i', { class: 'wmx-qspin', title: 'En cours de traitement' })
        : el('button', { class: 'wmx-qx', title: 'Retirer de la file', 'aria-label': 'Retirer de la file', onclick: () => { WMX.auctions?.removeQueued?.(b.id); updateChip(); } }, '×')));
    c.querySelector('.wmx-qrows').replaceChildren(...bidRows, ...S.queue.map((op) => {
      const running = op === S.current;
      const r = op.item.rarity;
      return el('div', { class: `wmx-qrow${running ? ' cur' : ''}` },
        el('b', { style: `color:rgb(${WMX.RARITY_RGB?.[r] || '200 200 200'})` }, r || ''),
        el('span', { class: 'wmx-qt', title: op.item.title }, op.item.title),
        el('small', {}, `${opLabel(op)}${running ? ' · en cours' : ''}`),
        running ? el('i', { class: 'wmx-qspin', title: 'En cours de traitement' })
          : el('button', { class: 'wmx-qx', title: 'Retirer de la file', 'aria-label': 'Retirer de la file', onclick: () => removeOp(op) }, '×'));
    }));
  }

  function clearQueue() {
    WMX.auctions?.clearQueued?.();
    S.queue = S.queue.filter((o) => o === S.current); // seul l'élément en cours de traitement ne peut pas être retiré
    S.batch.total = S.batch.done + S.queue.length;
    persist(); notify(); updateChip();
  }

  function journalOp(op, res) {
    const what = `${OP_LABEL[op.type] || op.type} : ${op.item.title}`;
    if (res.ok) WMX.journal?.add('File', `${what} — réussie${res.price ? ` (${res.price} W)` : ''}`);
    else if (res.skipped) WMX.journal?.add('File', `${what} — rien à faire (déjà fait)`);
    else if (res.limit) WMX.journal?.add('File', `${what} — limite d’enchères atteinte`, 'warn');
    else WMX.journal?.add('File', `${what} — échec : ${res.error || 'inconnu'}${res.tech ? ` [détail technique : ${res.tech}]` : ''}`, 'error'); // le détail technique reste dans le journal, pas dans les notifications
  }

  async function process() {
    if (S.running) return;
    S.running = true;
    notify();
    let unconfirmed = 0; // mises en vente de suite que le jeu n'a pas enregistrées
    try {
      while (S.queue.length) {
        if (S.hold) { await new Promise((r) => setTimeout(r, 150)); continue; } // en pause entre deux opérations (voir settle)
        const op = S.queue[0];
        S.step = true; // une opération est en train d'être prise puis traitée
        if (!(await claim(op))) { // déjà prise par un autre onglet
          console.warn('[WMX] file : opération déjà prise ailleurs', op.type, op.item?.title);
          S.queue = S.queue.filter((o) => o !== op);
          S.batch.total = Math.max(S.batch.done, S.batch.total - 1);
          S.step = false;
          updateChip(); notify();
          continue;
        }
        S.current = op;
        updateChip(); notify();
        let res;
        try { res = op.type === 'launch' ? await doLaunch(op.item) : op.type === 'cancel' ? await doCancel(op.item) : op.type === 'tag' ? await doTag(op.item) : await doFavorite(op.item); } catch (e) { console.warn('[WMX] file d’enchères', op.type, op.item.title, e); res = { error: 'problème inattendu (réessayez)', tech: `${e?.name || 'Erreur'} : ${e?.message || e}` }; }
        S.queue = S.queue.filter((o) => o !== op);
        S.current = null;
        journalOp(op, res);
        if (res.gone) window.dispatchEvent(new CustomEvent('wmx:discard', { detail: { card_id: op.item.card_id } })); // carte disparue : l'inventaire la retire
        resultListeners.forEach((cb) => { try { cb(op, res); } catch (_) { /* écouteur obsolète */ } });
        S.batch.done += 1;
        S.lastOpType = op.type;
        if (res.ok) S.batch.ok += 1;
        else if (res.limit) { // plus de place : on arrête les mises en vente restantes
          const rest = S.queue.filter((o) => o.type === 'launch').length + 1;
          S.queue = S.queue.filter((o) => o.type !== 'launch');
          S.batch.failed.push(`${rest} carte${rest > 1 ? 's' : ''} non lancée${rest > 1 ? 's' : ''} (limite de ${S.max} enchères)`);
          S.batch.total = S.batch.done + S.queue.length;
        } else if (res.error) S.batch.failed.push(`${op.item.title} : ${res.error}`);
        unconfirmed = res.unconfirmed ? unconfirmed + 1 : 0;
        if (unconfirmed >= 2 || res.blocked) { // le jeu n'enregistre rien pour l'instant : inutile d'enchaîner les autres cartes (17 s chacune), elles seront reprises plus tard
          const rest = S.queue.filter((o) => o.type === 'launch').length;
          if (rest) {
            S.queue = S.queue.filter((o) => o.type !== 'launch');
            S.batch.failed.push(`${rest} autre${rest > 1 ? 's' : ''} carte${rest > 1 ? 's' : ''} non tentée${rest > 1 ? 's' : ''} (le jeu n’enregistre pas les mises en vente pour l’instant)`);
            S.batch.total = S.batch.done + S.queue.length;
            WMX.journal?.add('File', `${rest} mise${rest > 1 ? 's' : ''} en vente abandonnée${rest > 1 ? 's' : ''} : ${res.blocked ? 'le jeu a refusé les demandes' : 'le jeu n’a pas enregistré les deux précédentes'}, reprise plus tard`, 'warn');
          }
        }
        persist(); updateChip(); notify();
        S.step = false;
      }
      const b = S.batch;
      if (b.total > 1 || b.failed.length) {
        if (b.failed.length) {
          const more = b.failed.length > 2 ? ` Et ${b.failed.length - 2} autre${b.failed.length > 3 ? 's' : ''} : voir le journal.` : '';
          WMX.notify?.({ kind: 'warn', ms: 12000, title: `${b.ok} réussie${b.ok > 1 ? 's' : ''}, ${b.failed.length} à revoir`, text: `${b.failed.slice(0, 2).join(' · ')}.${more}` });
        } else WMX.toast(`C’est terminé : ${b.ok} opération${b.ok > 1 ? 's' : ''} réussie${b.ok > 1 ? 's' : ''}.`, 6000);
      } else if (b.ok) {
        WMX.toast({ launch: 'Enchère lancée. Recliquez sur ⚡ pour l’annuler.', cancel: 'Enchère annulée : la carte est de retour dans votre collection.', favorite: 'Favori mis à jour.', tag: 'Étiquette mise à jour.' }[S.lastOpType] || 'Terminé.', 5000);
      }
      const lastLaunched = S.lastLaunched && S.selling.get(S.lastLaunched);
      if (lastLaunched) prewarm(lastLaunched); // prépare l'annulation éventuelle de la dernière enchère lancée
    } finally {
      S.running = false;
      S.current = null;
      S.step = false;
      S.batch = { done: 0, total: 0, ok: 0, failed: [] };
      updateChip(); notify();
    }
  }

  function enqueue(op) {
    op.id = op.id || newId();
    if (!S.running && !S.queue.length) S.batch = { done: 0, total: 0, ok: 0, failed: [] };
    S.queue.push(op);
    S.batch.total += 1;
    if (op.type === 'launch') S.lastLaunched = op.item.card_id;
    persist(); updateChip(); notify();
    process();
  }

  const stateOf = (cardId) => {
    if (S.current && isAuctionOp(S.current) && S.current.item.card_id === cardId) return S.current.type === 'launch' ? 'working' : 'cancelling';
    const q = S.queue.find((o) => isAuctionOp(o) && o.item.card_id === cardId);
    if (q) return q.type === 'launch' ? 'queued' : 'cancelling';
    return S.selling.has(cardId) ? 'live' : 'idle';
  };
  const favState = (cardId) => (S.current?.type === 'favorite' && S.current.item.card_id === cardId) || S.queue.some((o) => o.type === 'favorite' && o.item.card_id === cardId) ? 'working' : 'idle';
  const isStarred = (item) => (S.fav.has(item.card_id) ? S.fav.get(item.card_id) : !!item.starred);

  WMX.quick = {
    refresh,
    onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    onResult(cb) { resultListeners.add(cb); return () => resultListeners.delete(cb); },
    isRunning: () => S.running || S.queue.length > 0,
    /**
     * Met la file en pause entre deux opérations et rend vrai quand plus aucune n'est en cours (au plus `ms` ms ; faux sinon, la file reprend). Sert
     * avant un rechargement de la page : les opérations en attente sont mémorisées et reprennent d'elles-mêmes ; seule celle en cours serait perdue.
     * Après un rechargement réussi la pause disparaît avec la page ; sinon `release()` relance la file.
     */
    async settle(ms = 25000) {
      S.hold = true;
      const end = Date.now() + ms;
      while (S.step && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
      if (S.step) { S.hold = false; return false; }
      await pending; // file mémorisée à jour
      return true;
    },
    release() { S.hold = false; },
    stateOf,
    favState,
    isStarred,
    /**
     * Opérations en lot sur des cartes (actions en lot) : 'favorite' (want 'on' | 'off'), 'tag' (tag, add). La défausse en lot est celle, native, du jeu (sélection de la collection).
     * Chaque carte est mise dans la même file que les enchères, traitée en arrière-plan, et reprend après un rechargement.
     */
    bulk(type, items, extra = {}) {
      for (const it of items) enqueue({ type, item: slim({ ...it, ...extra }) });
      return items.length;
    },
    /** Ajoute ou retire le favori (file d'attente, comme les enchères). */
    toggleFavorite(item) {
      if (favState(item.card_id) === 'working') return;
      enqueue({ type: 'favorite', item: slim({ ...item, starred: isStarred(item) }) });
    },
    selling: (cardId) => S.selling.get(cardId) || null,
    /** Vrai si le jeu indique que cette carte n'est plus à nous (vendue…), d'après la dernière lecture de « mes ventes ». */
    notOwned: (cardId) => S.notOwned.has(cardId),
    count: () => S.selling.size,
    queued: () => S.queue.filter((o) => o.type === 'launch').length,
    max: () => S.max,
    /** Texte de l'infobulle du bouton ⚡ d'une carte. */
    hint(item) {
      const st = stateOf(item.card_id);
      if (st === 'queued') return 'En file d’attente : sera mise en vente automatiquement (recliquez pour la retirer de la file)';
      if (st === 'working') return 'Mise en vente en cours…';
      if (st === 'cancelling') return 'Annulation en cours…';
      const a = S.selling.get(item.card_id);
      if (a) return `En vente à ${a.base_amount} W${a.current_bid ? ` (mise actuelle ${a.current_bid} W)` : ''} : cliquez pour annuler`;
      if (isStarred(item)) return 'Carte favorite : verrouillée, impossible de la vendre';
      const c = cfg();
      const p = WMX.prices.get(item.card_id, item.rarity);
      if (!p && WMX.prices.has(item.card_id) && HIGH.has(item.rarity)) return `Aucune vente connue pour cette carte en ${item.rarity} : pas d’enchère rapide au prix par défaut, mettez-la en vente vous-même`;
      if (!p && WMX.prices.has(item.card_id)) return `Enchère rapide : ${c.noSale} W pendant ${c.dur} (aucune vente sur le marché : prix par défaut)`;
      return p ? `Enchère rapide : ${startPrice(p)} W pendant ${c.dur} (moyenne ${Math.round(p.avg)} W ${c.pct > 0 ? '+' : c.pct < 0 ? '−' : '±'} ${Math.abs(c.pct)} %)` : 'Enchère rapide (le prix sera chargé automatiquement)';
    },
    /** Annule la vente d'une carte (depuis la page Enchères). Renvoie false si la carte n'est plus en vente. */
    cancelItem(item) {
      if (!S.selling.has(item.card_id) || stateOf(item.card_id) === 'cancelling') return false;
      enqueue({ type: 'cancel', item: slim(item) });
      return true;
    },
    /** Un clic met en file ; sur une carte en file il la retire ; sur une carte en vente il annule l'enchère. */
    toggle(item) {
      const id = item.card_id;
      const st = stateOf(id);
      if (st === 'working' || st === 'cancelling') return WMX.toast('Cette carte est en cours de traitement…');
      if (st === 'queued') {
        S.queue = S.queue.filter((o) => !(o.item.card_id === id && o.type === 'launch'));
        S.batch.total = Math.max(S.batch.done, S.batch.total - 1);
        persist(); updateChip(); notify();
        return undefined;
      }
      if (st === 'live') return enqueue({ type: 'cancel', item: slim(item) });
      if (isStarred(item)) return WMX.toast('Cette carte est en favori : le jeu la verrouille. Retirez l’étoile pour pouvoir la vendre.', 6000, { kind: 'warn' });
      if (S.selling.size + WMX.quick.queued() >= S.max) return WMX.toast(`Vous ne pouvez pas avoir plus de ${S.max} ventes en même temps : ${S.selling.size} en cours, ${WMX.quick.queued()} en attente.`, 6000, { kind: 'warn' });
      const ahead = S.queue.length; // opérations déjà en attente (assistant de vente, autres cartes…)
      enqueue({ type: 'launch', item: slim(item) });
      // Retour immédiat : sans lui, le clic sur ⚡ ne semblait rien faire (la mise en vente prend plusieurs secondes, la file peut être occupée).
      WMX.toast(ahead ? `« ${item.title} » : en file d’attente (${ahead} opération${ahead > 1 ? 's' : ''} avant elle)…` : `« ${item.title} » : mise en vente en cours…`, 4000);
      return undefined;
    },
  };

  window.addEventListener('wmx:bids', () => updateChip()); // la file des surenchères (auctions.js) change : la pastille la montre

  // Reprise : une file mémorisée (page rechargée en cours de route) repart toute seule.
  (async () => {
    const stored = await WMX.store.get('quickQueue', []);
    // Une défausse est définitive et n'existe plus dans l'extension (défausse native du jeu) : toute opération de ce type, héritée d'une ancienne version, est abandonnée.
    const q = stored.filter((o) => o.type !== 'discard').map((o) => ({ ...o, id: o.id || newId() }));
    if (q.length !== stored.length || q.some((o, i) => o.id !== stored[i]?.id)) {
      await WMX.store.set('quickQueue', q);
      setTimeout(() => WMX.toast?.(`${stored.length - q.length} défausse${stored.length - q.length > 1 ? 's' : ''} en attente abandonnée${stored.length - q.length > 1 ? 's' : ''} (page rechargée) : relancez-les depuis la sélection si besoin.`, 9000), 3000);
    }
    if (!q.length) return;
    S.queue = q.map((o) => ({ id: o.id, type: o.type, item: o.item }));
    S.batch = { done: 0, total: q.length, ok: 0, failed: [] };
    updateChip();
    await sleep(4000); // laisse les réglages et les prix se charger
    await WMX.prices.load();
    process();
  })();
})();
