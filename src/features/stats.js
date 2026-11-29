// Statistiques d'ouverture : paquets, cartes, répartition des raretés.
(() => {
  const ALIASES = {
    legendaire: 'L', ultra_rare: 'UR', super_rare: 'SR', rare: 'R', peu_commun: 'PC', commun: 'C',
  };
  WMX.normRarity = (r) => {
    const s = String(r || '').toLowerCase().trim();
    const direct = ALIASES[s] || (WMX.RARITIES.includes(r) ? r : WMX.RARITIES.find((x) => x.toLowerCase() === s) || null);
    if (direct) return direct;
    // Pastille d'une carte « shiny » : le texte lu est « L✦ shiny » (sigle suivi d'une étoile), le sigle est la rareté.
    const lead = s.match(/^(pc|sr|ur|c|r|l)(?![a-zà-ÿ_])/);
    return lead ? lead[1].toUpperCase() : null;
  };

  const today = () => new Date().toLocaleDateString('sv-SE'); // AAAA-MM-JJ, heure locale
  const empty = () => ({ packs: 0, cards: 0, rarity: Object.fromEntries(WMX.RARITIES.map((r) => [r, 0])), since: Date.now(), value: 0, valuedPacks: 0 });
  // Pendant l'ouverture auto les cartes ne sont pas encore « vues » : compter chaque paquet tout de suite ferait bouger la répartition des
  // raretés sous les yeux de l'utilisateur (une UR tirée se verrait dans le menu). Les paquets sont donc retenus (mémorisés, seule la rareté
  // de chaque carte) et comptés d'un coup à l'arrêt de l'ouverture auto.
  let holding = false;
  let recordChain = Promise.resolve();
  const PACK_LOG_MAX = 10000; // historique détaillé : les 10 000 derniers paquets (~60 octets chacun)
  /**
   * Résumé d'un paquet pour l'historique détaillé (panneau « Statistiques » de la page Paquets) : heure, raretés des cartes, cartes illustrées,
   * cartes déjà possédées (null : inconnu) et paquet PRO du jour. « Déjà possédée » : le jeu renvoie avec le paquet les exemplaires possédés des
   * cartes tirées (owned_copies) ; un exemplaire qui n'est pas l'un de ceux du paquet existait avant. Une carte tirée deux fois dans le même paquet
   * compte aussi, la seconde fois.
   */
  function packEntry(cards, { pro = false, owned = null } = {}) {
    const mine = new Set(cards.map((c) => c.user_card_id).filter(Boolean));
    const seen = new Map();
    let dup = Array.isArray(owned) ? 0 : null;
    for (const c of cards) {
      const n = seen.get(c.id) || 0;
      seen.set(c.id, n + 1);
      if (dup == null) continue;
      const before = owned.filter((o) => o && o.card_id === c.id && !mine.has(o.id)).length;
      if (before > 0 || n > 0) dup += 1;
    }
    return {
      t: Date.now(),
      r: cards.map((c) => WMX.normRarity(c.rarity) || '?').join(','),
      img: cards.filter((c) => c.image_url && !c.hide_image && !c.nsfw_image).length,
      dup,
      pro: !!pro,
    };
  }
  WMX.packEntry = packEntry;
  WMX.stats = {
    /** Retient les statistiques des paquets ouverts jusqu'à `release()`. */
    hold() { holding = true; },
    /** Compte les paquets retenus (et reprend l'enregistrement immédiat). */
    async release() {
      holding = false;
      const held = await WMX.store.get('statsHeld', []);
      if (!held.length) return;
      await WMX.store.set('statsHeld', []);
      for (const h of held) await (Array.isArray(h) ? this.recordNow(h) : this.recordNow(h.cards, h.entry)); // ancien format : raretés seules
    },
    /** Paquet ouvert : statistiques du jour et historique détaillé. meta : { pro, owned } (voir packEntry). */
    async record(cards, meta = {}) {
      const entry = packEntry(cards, meta);
      // Seuls les paquets ouverts PAR l'ouverture auto attendent son arrêt (leurs cartes ne sont pas encore montrées). Avant, tant que l'auto
      // était allumée, même les paquets ouverts à la main n'étaient comptés nulle part (« Aujourd'hui : 0 » après deux paquets).
      if (!holding || !this.autoOpening) return this.recordNow(cards, entry);
      const held = await WMX.store.get('statsHeld', []);
      held.push({ cards: cards.map((c) => ({ rarity: c.rarity })), entry }); // l'heure du paquet est celle de son ouverture, pas de l'arrêt de l'auto
      await WMX.store.set('statsHeld', held);
    },
    /** Vrai pendant qu'un paquet est ouvert par l'ouverture auto (boosters.js). */
    autoOpening: false,
    /** Paquets de l'ouverture auto en attente (comptés à son arrêt). */
    async heldCount() { return (await WMX.store.get('statsHeld', [])).length; },
    /** Historique par jour { 'AAAA-MM-JJ': { packs, cards, rarity } }. */
    async history() { return WMX.store.get('history', {}); },
    /** Historique détaillé, paquet par paquet (le plus ancien d'abord) : [{ t, r: 'C,C,PC,R,SR', img, dup, pro }]. */
    async packs() { return WMX.store.get('packLog', []); },
    async get() { return WMX.store.get('stats', empty()); },
    async reset() { await WMX.store.set('stats', empty()); },
    /** Valeur (somme des moyennes du marché) d'un lot de `packs` paquets dont TOUS les prix sont connus. */
    async addValue(value, packs) {
      const s = await this.get();
      s.value = (s.value || 0) + value;
      s.valuedPacks = (s.valuedPacks || 0) + packs;
      await WMX.store.set('stats', s);
    },
    /** Enregistrements l'un après l'autre : deux paquets arrivés ensemble (paquet normal et PRO, ouverture en parallèle) ne s'écrasent plus. */
    recordNow(cards, entry = null) {
      const run = recordChain.then(() => this.recordOne(cards, entry), () => this.recordOne(cards, entry));
      recordChain = run.catch(() => {});
      return run;
    },
    async recordOne(cards, entry = null) {
      const s = await this.get();
      s.packs += 1;
      for (const c of cards) {
        const r = WMX.normRarity(c.rarity);
        s.cards += 1;
        if (r) s.rarity[r] += 1;
      }
      await WMX.store.set('stats', s);
      // Historique par jour (conservé même après « Réinitialiser les statistiques »).
      const h = await WMX.store.get('history', {});
      const d = (h[today()] ||= { packs: 0, cards: 0, rarity: Object.fromEntries(WMX.RARITIES.map((r) => [r, 0])) });
      d.packs += 1;
      for (const c of cards) {
        const r = WMX.normRarity(c.rarity);
        d.cards += 1;
        if (r) d.rarity[r] += 1;
      }
      await WMX.store.set('history', h);
      if (entry) {
        const log = await WMX.store.get('packLog', []);
        log.push(entry);
        if (log.length > PACK_LOG_MAX) log.splice(0, log.length - PACK_LOG_MAX);
        await WMX.store.set('packLog', log);
      }
    },
    async exportCsv() {
      const h = await WMX.store.get('history', {});
      const rows = ['date,paquets,cartes,' + WMX.RARITIES.join(',')];
      for (const day of Object.keys(h).sort()) rows.push([day, h[day].packs, h[day].cards, ...WMX.RARITIES.map((r) => h[day].rarity[r])].join(','));
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([rows.join('\n') + '\n'], { type: 'text/csv' }));
      a.download = 'wikimasters-historique.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    },
  };

  WMX.register({
    name: 'stats',
    init() {
      // Une réponse POST dont le chemin évoque l'ouverture d'un paquet et contenant des cartes.
      WMX.onApi(({ path, method, data }) => {
        if (method !== 'POST' || !/pull|pack|open|booster/i.test(path)) return;
        const cards = WMX.findCards(data?.cards || data);
        if (cards.length) WMX.stats.record(cards, { pro: /pro-daily/.test(path), owned: Array.isArray(data?.owned_copies) ? data.owned_copies : null });
      });
    },
  });
})();
