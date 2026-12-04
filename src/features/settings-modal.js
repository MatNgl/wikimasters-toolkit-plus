// Fenêtre flottante « Paramètres de l'extension » (mêmes principes que le modal de l'ancienne extension,
// avec notre style et nos réglages). Les changements ne sont appliqués qu'avec « Appliquer ».
(() => {
  const { el } = WMX.dom;
  const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;

  WMX.DEFAULTS = {
    speed: 'normal', order: 'rarity', images: true, openParallel: true,
    stopOn: 'off', reserve: 0, fullStockOpen: true, anticipate: true, dailyLimitWait: true, dailyLimitRetryMin: 30,
    quickPct: -10, quickDuration: '1h', quickPrudent: false, auctionBubble: true, auctionNotify: true, autoReload: true,
    autoDefaultMode: 'time', autoDefaultSecs: 35, autoCapMode: 'avg', autoCapW: 100, autoCapPct: 20, autoDefaultOn: false, watchMax: 12, autoSell: false, autoSellTags: 'VENTE', autoSellMax: 5, autoSellCap: 500, autoSellOrder: 'avg', autoSellPriorityRar: '', autoSellStrict: true, autoSellRelistLimit: true, autoSellRelistMax: 4, autoSellRotate: false, quickNoSalePrice: 10, cardStyle: true, cardShowDesc: true, cardShowStats: true,
    avgStyle: 'pill', avgCollection: true, avgMarket: true, avgBubble: true, avgGlobal: true, avgProfiles: true, avgTrades: true, avgReveal: true,
  };

  /** Réglages d'anciennes versions : le coefficient du prix de départ (0,9) devient un pourcentage (−10). */
  WMX.migrateSettings = (s) => {
    if (s && s.quickPct == null && Number(s.quickCoef) > 0) s.quickPct = Math.round((Number(s.quickCoef) - 1) * 100);
    if (s) delete s.quickCoef;
    // Styles d'ouverture et tiroir à cartes retirés (1.0.91) : une seule ouverture, en parallèle par défaut.
    // Le réglage d'ouverture en parallèle s'appelle openParallel (activé par défaut pour tous, y compris ceux qui avaient testé packParallel).
    if (s) { delete s.revealStyle; delete s.packDrawer; delete s.packParallel; }
    if (s && (s.avgStyle === 'tag' || s.avgStyle === 'preview')) s.avgStyle = 'pill'; // « étiquette » et aperçu sur les cartes retirés (1.1.10) : l'aperçu est dans les Paramètres
    return s || {};
  };

  // La mise à jour automatique n'existe que dans la version de développement (permission « alarms ») : absente de la version publiée.
  const devBuild = () => { try { return !!chrome.runtime.getManifest().permissions?.includes('alarms'); } catch (_) { return false; } };

  const SECTIONS = [
    {
      title: 'Révélation',
      desc: 'Animation et ordre d’affichage des cartes après l’ouverture.',
      items: [
        { key: 'speed', type: 'select', label: 'Vitesse de révélation', desc: 'Durée des secousses et des retournements.',
          options: [['normal', 'Normale'], ['fast', 'Rapide'], ['instant', 'Instantanée']] },
        { key: 'order', type: 'select', label: 'Ordre des cartes', desc: 'Du plus commun au plus rare, ou dans l’ordre du tirage.',
          options: [['rarity', 'Par rareté'], ['draw', 'Du tirage']] },
        { key: 'images', type: 'toggle', label: 'Images et descriptions Wikipédia', desc: 'Affiche l’illustration et la description de chaque carte (une requête vers Wikipédia par carte).' },
      ],
    },
    {
      title: 'Ouverture des paquets',
      desc: 'Où s’ouvrent vos paquets (« Tout ouvrir » et ouverture auto).',
      items: [
        { key: 'openParallel', type: 'toggle', label: 'Ouverture en parallèle', desc: 'Ouvre vos paquets dans une page invisible, depuis n’importe quelle page.',
          help: 'Activée (par défaut) : « Tout ouvrir » et l’ouverture auto se font dans une page Paquets invisible, depuis n’importe quelle page du jeu (Collection, Marché, Échanges…). Vous continuez à jouer ; la progression et le nombre de paquets s’affichent sur le cadran des paquets, et les cartes sont révélées à la fin. L’ouverture auto n’attend plus votre retour sur la page Paquets : votre stock n’atteint jamais le maximum. Les demandes envoyées au jeu sont les mêmes qu’avec la page Paquets affichée. Si le jeu demande une vérification humaine, elle s’affiche au centre de l’écran. « Arrêter l’ouverture » (menu des paquets) garde les paquets restants. Désactivée : ouverture sur la page Paquets, en plein écran.' },
      ],
    },
    {
      title: 'Ouverture automatique',
      desc: 'À chaque fin d’intervalle, « Ouvrir automatiquement » ouvre tous les paquets disponibles (au-dessus de la réserve).',
      items: [
        { key: 'stopOn', type: 'select', label: 'S’arrêter sur une belle carte', desc: 'Arrête l’ouverture auto dès qu’une carte de cette rareté (ou mieux) est tirée.',
          options: [['off', 'Jamais'], ['SR', 'SR ou mieux'], ['UR', 'UR ou mieux'], ['L', 'Légendaire']] },
        { key: 'reserve', type: 'select', label: 'Réserve de paquets', desc: 'Paquets gardés en stock : l’auto n’ouvre que s’il en reste plus.', number: true,
          options: [...Array(10).keys()].map((i) => [i, plural(i, 'paquet')]) },
        { key: 'fullStockOpen', type: 'toggle', label: 'Ouvrir quand le stock est plein', desc: 'Stock plein (par exemple 20/20), ouvre aussitôt les paquets au-dessus de la réserve pour ne pas bloquer la régénération.' },
        { key: 'anticipate', type: 'toggle', label: 'Anticiper le blocage du stock', desc: 'Ouvre un paquet plus tôt si le stock risque d’être plein avant la prochaine ouverture planifiée.' },
        { key: 'dailyLimitWait', type: 'toggle', label: 'Limite quotidienne : attendre et réessayer', desc: 'Quand le jeu dit « limite quotidienne atteinte », l’ouverture auto se met en pause au lieu de s’arrêter, puis réessaie.', help: 'Activé (recommandé) : l’ouverture auto reste active, garde les cartes déjà tirées et réessaie à l’heure indiquée par le jeu, sinon toutes les N minutes : vous ne perdez plus de paquets parce qu’elle s’était arrêtée. Désactivé : elle s’arrête et montre les cartes, comme avant.' },
        { key: 'dailyLimitRetryMin', type: 'number', min: 5, max: 240, step: 5, showIf: 'dailyLimitWait', label: 'Nouvel essai toutes les (min)', desc: 'Délai entre deux essais quand le jeu n’indique pas l’heure de reprise (30 par défaut). Chaque essai ne coûte qu’une requête.' },
      ],
    },
    {
      title: 'Enchère rapide',
      desc: 'Réglages du bouton ⚡ de la collection : prix de départ = moyenne du marché, plus ou moins un pourcentage.',
      items: [
        { key: 'quickPct', type: 'number', min: -90, max: 500, step: 5, label: 'Prix de départ par rapport à la moyenne (%)', desc: '−10 = 10 % sous la moyenne, 0 = la moyenne, +10 = 10 % au-dessus, +100 = le double. Arrondi à l’entier (1 W minimum).' },
        { key: 'quickNoSalePrice', type: 'number', min: 1, max: 1000000, step: 1, label: 'Prix de départ sans moyenne (W)', desc: 'Pour une carte sans aucune vente sur le marché (« Sans vente ») : prix de départ utilisé à la place de la moyenne. 10 W par défaut.' },
        { key: 'quickDuration', type: 'select', label: 'Durée de l\u2019enchère', desc: 'Durée proposée par défaut (celles du jeu).',
          options: [['10min', '10 min'], ['30min', '30 min'], ['1h', '1 h'], ['3h', '3 h'], ['6h', '6 h'], ['12h', '12 h']] },
        { key: 'quickPrudent', type: 'toggle', label: 'Mode prudent', desc: 'Le prix de départ ne dépasse pas 1,2 fois la dernière vente.' },
      ],
    },
    {
      title: 'Assistant de vente',
      desc: 'Garde des enchères actives avec vos cartes portant certaines étiquettes, et remet en vente celles qui n’ont pas trouvé preneur. Même prix de départ et même durée que le bouton ⚡. Pour vendre des cartes précises, donnez-leur l’étiquette (sélection du jeu → étiquette).',
      items: [
        { key: 'autoSell', type: 'toggle', label: 'Activer l’assistant de vente', desc: 'Désactivé par défaut : une fois activé, il met de vraies cartes en vente tout seul (jamais une favorite).' },
        { type: 'action', label: 'État de l’assistant', desc: 'Pourquoi il met (ou ne met pas) telle carte en vente, prochaines cartes, cartes écartées. Aussi dans la bulle des enchères.', button: 'Voir les détails', run: () => WMX.autoSell?.openPanel() },
        { type: 'action', label: 'Forcer une passe', desc: 'Lance tout de suite une passe de l’assistant, sans attendre la prochaine (toutes les 45 s).', button: 'Lancer maintenant', run: () => WMX.autoSell?.runNow() },
        { key: 'autoSellTags', type: 'tags', label: 'Étiquettes à vendre', desc: 'Cochez une ou plusieurs étiquettes de votre compte. Seules les cartes qui en portent une sont concernées.' },
        { key: 'autoSellCap', type: 'number', min: 1, max: 1000000, step: 10, label: 'Prix de départ maximum (W)', desc: 'Garde-fou : aucune carte mise en vente au-dessus de ce prix de départ (500 W par défaut).', help: 'Garde-fou : l’assistant ne met jamais en vente une carte dont le prix de départ dépasserait ce montant (500 W par défaut). Pour une carte plus chère, utilisez le bouton ⚡ vous-même.' },
        { key: 'autoSellMax', type: 'number', min: 1, max: 10, step: 1, label: 'Enchères actives visées', desc: 'Nombre d’enchères en cours que l’assistant complète (vos ventes manuelles comptent).', help: 'L’assistant complète jusqu’à ce nombre d’enchères en cours (vos ventes manuelles comptent). Jamais plus que la limite de votre compte, lue sur le jeu : 5 enchères en compte classique, 10 en compte Pro.' },
        { key: 'autoSellPriorityRar', type: 'rarityOrder', label: 'Raretés à vendre', desc: 'Toutes les raretés, ou seulement celles de la liste, dans leur ordre (n°1 d’abord).', help: '« Toutes les raretés » : aucune restriction. « Seulement celles-ci » : l’assistant ne vend QUE les raretés de la liste, dans leur ordre (n°1 d’abord). Les cartes étiquetées d’une autre rareté ne sont jamais mises en vente. Quand il n’en reste plus, la bulle des enchères le dit.' },
        { key: 'autoSellStrict', type: 'toggle', label: 'Une rareté à la fois', desc: 'Activé : la rareté suivante attend qu’il ne reste plus aucune carte de la précédente.', help: 'Activé (recommandé) : la rareté n°2 n’est mise en vente que lorsqu’il ne reste plus aucune carte n°1 à vendre, y compris celles déjà en vente qui pourraient revenir invendues. Les places restent libres en attendant. Désactivé : les places libres sont complétées avec la rareté suivante. Une favorite ou une carte au-dessus du prix maximum ne retient jamais la liste.' },
        { key: 'autoSellRotate', type: 'toggle', label: 'Rotation des cartes', desc: 'Une carte déjà mise en vente ne repasse qu’après toutes les autres (un tour complet), sans limite par jour.', help: 'Pour une grande étiquette de vente (des milliers de cartes) : l’assistant ne retente plus toujours les mêmes cartes. Une carte mise en vente dans le tour en cours attend que toutes les autres, étiquettes de vente confondues, aient eu leur tour ; puis un nouveau tour commence. Il n’y a plus de limite par 24 h. Avec « Une rareté à la fois », une rareté est finie quand toutes ses cartes sont passées (vendues ou non). L’avancement du tour est dans « État de l’assistant ».' },
        { key: 'autoSellRelistLimit', type: 'toggle', hideIf: 'autoSellRotate', label: 'Limiter les remises en vente', desc: 'Activé : une carte invendue n’est remise en vente qu’un nombre limité de fois par 24 h.', help: 'Activé : une carte qui revient invendue n’est remise en vente qu’un nombre limité de fois par 24 h, puis l’assistant passe aux autres cartes (elle est reprise quand la plus ancienne mise en vente a plus de 24 h). Désactivé : remise en vente sans limite tant qu’elle ne trouve pas preneur.' },
        { key: 'autoSellRelistMax', type: 'number', min: 1, max: 50, step: 1, showIf: 'autoSellRelistLimit', hideIf: 'autoSellRotate', label: 'Mises en vente par carte (sur 24 h)', desc: 'Nombre de fois qu’une même carte peut être mise en vente par l’assistant sur 24 h, échecs compris (4 par défaut).' },
        { key: 'autoSellOrder', type: 'select', label: 'Ordre dans une même rareté', desc: 'Quelles cartes l’assistant met en vente en premier (sans liste de raretés : parmi toutes les cartes étiquetées).',
          options: [['avg', 'Meilleure moyenne d’abord'], ['avgLow', 'Moyenne la plus basse d’abord'], ['rarityHigh', 'Raretés les plus hautes d’abord'], ['rarityLow', 'Raretés les plus basses d’abord']] },
      ],
    },
    {
      title: 'Enchères',
      desc: 'Bulle flottante : vos mises et vos ventes en cours, avec « Surenchérir » (mise exacte du minimum proposé).',
      items: [
        { key: 'auctionBubble', type: 'toggle', label: 'Bulle flottante des enchères', desc: 'Affichée en bas à droite sur toutes les pages du jeu ; actualisée chaque minute (toutes les 8 s quand elle est ouverte).' },
        { key: 'auctionNotify', type: 'toggle', label: 'Alertes d’enchères', desc: 'Quand vous êtes surenchéri ou qu’une de vos enchères passe sous 2 minutes.', help: 'Notification quand vous êtes surenchéri ou qu’une de vos enchères passe sous 2 minutes (le navigateur demande l’autorisation au premier clic sur la bulle).' },
      ],
    },
    {
      title: 'Mises automatiques',
      desc: 'Réglages proposés par défaut quand vous programmez une mise automatique (bouton ⏱ d’une mise). Elle mise toujours le minimum du jeu.',
      items: [
        { key: 'autoDefaultMode', type: 'select', label: 'Déclencheur par défaut', desc: 'Quand miser automatiquement.',
          options: [['time', 'Sous un délai avant la fin (surenchère à chaque fois)'], ['outbid', 'Dès que je suis surenchéri']] },
        { key: 'autoDefaultSecs', type: 'number', min: 5, max: 3600, step: 5, label: 'Délai avant la fin (secondes)', desc: 'Pour « sous un délai » : on surenchérit tant que le compteur est sous ce délai (20 s au moins).', help: 'Pour « sous un délai » : tant que le compteur est en dessous, on surenchérit à chaque fois qu’un autre joueur nous dépasse. Gardez une marge : le délai de réponse du jeu dépend de votre connexion (au moins 20 s).' },
        { key: 'autoCapMode', type: 'select', label: 'Plafond par défaut', desc: 'Limite au-delà de laquelle l’extension ne mise plus.',
          options: [['avg', 'Selon la moyenne du marché'], ['abs', 'Valeur fixe en W'], ['none', 'Aucun plafond']] },
        { key: 'autoCapPct', type: 'number', min: -90, max: 500, step: 5, label: 'Écart à la moyenne (%)', desc: 'Pour le plafond « selon la moyenne » : +30 = jusqu’à 30 % au-dessus de la moyenne, 0 = à la moyenne, −10 = en dessous.' },
        { key: 'autoCapW', type: 'number', min: 1, max: 100000, step: 1, label: 'Plafond fixe (W)', desc: 'Pour le plafond « valeur fixe ».' },
        { key: 'watchMax', type: 'number', min: 1, max: 50, step: 1, label: 'Surveillances en même temps (maximum)', desc: 'Nombre d’enchères suivies avec « Surveiller » en même temps (12 par défaut).', help: 'Nombre d’enchères que vous pouvez surveiller avec « Surveiller ». Chaque enchère surveillée est relue régulièrement auprès du jeu : plus il y en a, plus l’extension envoie de requêtes (12 par défaut, prudent).' },
        { key: 'autoDefaultOn', type: 'toggle', label: 'Appliquer aux nouvelles mises', desc: 'Programme automatiquement ces réglages sur chaque nouvelle mise que vous placez (désactivé par défaut).' },
      ],
    },
    {
      title: 'Moyennes du marché',
      desc: 'La moyenne de la semaine (celle de la vue du marché du jeu) affichée sur les cartes : choisissez où, et sous quelle forme. Masquée quelque part, elle n’y est plus demandée au jeu ; l’enchère rapide ⚡ et l’assistant de vente s’en servent toujours.',
      items: [
        { key: 'avgStyle', type: 'avgStyle', label: 'Forme sur les cartes', desc: 'Toujours au même endroit de la carte, quels que soient le titre, la description et les étiquettes. Pastille : « Moy. 1 577 W ». Compacte : « 1 577 W », plus petite. Onglet : en haut au centre, avec la tendance de la semaine. Ruban : bande fine en bas de la carte, avec la tendance. L’aperçu montre la forme choisie.',
          options: [['pill', 'Pastille'], ['compact', 'Pastille compacte'], ['tab', 'Onglet'], ['strip', 'Ruban']] },
        { key: 'avgCollection', type: 'toggle', label: 'Collection', desc: 'Sur chaque carte de votre collection (vue du jeu et vue étendue).' },
        { key: 'avgMarket', type: 'toggle', label: 'Marché', desc: 'Sous chaque enchère : moyenne et verdict (bonne affaire, prix correct, trop cher), et sur la page d’une enchère.' },
        { key: 'avgBubble', type: 'toggle', label: 'Bulle des enchères', desc: 'Dans la liste de vos mises et de vos ventes.' },
        { key: 'avgGlobal', type: 'toggle', label: 'Toutes les cartes', desc: 'Sur chaque carte de la page « Toutes les cartes ».' },
        { key: 'avgProfiles', type: 'toggle', label: 'Profils', desc: 'Votre vitrine et la collection des autres joueurs (amis compris).' },
        { key: 'avgTrades', type: 'toggle', label: 'Échanges', desc: 'Sur les cartes d’un échange et le bilan (ce que vous donnez, ce que vous recevez).' },
        { key: 'avgReveal', type: 'toggle', label: 'Ouverture des paquets', desc: 'Sur les cartes tirées, au moment de la révélation.' },
      ],
    },
    {
      title: 'Aspect des cartes',
      desc: 'Apparence des cartes dans la page Collection.',
      items: [
        { key: 'cardShowDesc', type: 'toggle', label: 'Afficher la description', desc: 'Courte description Wikipédia sous le titre de la carte. Masquée, le titre peut tenir sur trois lignes.' },
        { key: 'cardShowStats', type: 'toggle', label: 'Afficher l’attaque et la défense', desc: 'Les deux valeurs en bas de chaque carte (épées et bouclier).' },
        { key: 'cardStyle', type: 'toggle', label: 'Style de carte plein cadre', desc: 'Illustration sur toute la carte, cadre à la couleur de la rareté, reflet.', help: 'Illustration sur toute la carte, texte sur dégradé, cadre à la couleur de la rareté, vagues fines et reflet. Désactivez pour revoir les cartes du jeu telles quelles (actualisez la page).' },
      ],
    },
    {
      title: 'Extension', dev: true,
      desc: 'Pour les essais : l’extension surveille son dossier et se recharge quand une nouvelle version y est déposée.',
      items: [
        { key: 'autoReload', type: 'toggle', label: 'Mise à jour automatique', desc: 'Vérifie chaque minute ; après un rechargement, actualisez l’onglet du jeu (F5).' },
      ],
    },
    {
      title: 'Présentation et nouveautés',
      desc: 'La présentation de l’extension et la liste de ce qui a changé à chaque version (affichée une fois après chaque mise à jour).',
      items: [
        { type: 'action', label: 'Nouveautés', desc: 'Ce qui a été ajouté ou corrigé dans les dernières versions.', button: 'Voir les nouveautés', run: () => { closeAll(); WMX.whatsNew?.showChanges(); } },
        { type: 'action', label: 'Présentation', desc: 'Les principales fonctions de l’extension, en cinq étapes.', button: 'Revoir la présentation', run: () => { closeAll(); WMX.whatsNew?.showTour(); } },
      ],
    },
    {
      title: 'Journal d’activité',
      desc: 'Les derniers événements de l’extension (file d’attente, assistant de vente, incidents), gardés sur cet ordinateur.',
      items: [
        { type: 'action', label: 'Journal', desc: 'Ce que l’extension a fait et ce qui a échoué, avec l’heure.', button: 'Afficher', run: () => WMX.journal.show() },
        { type: 'action', label: 'Diagnostic', desc: 'Copie le journal pour le transmettre en cas de problème.', button: 'Copier', run: () => WMX.journal.copy() },
        { type: 'action', label: 'Activité en direct', desc: 'Ce que l’extension fait en arrière-plan : pages du jeu cachées, enchères surveillées, requêtes envoyées au jeu, fluidité de la page (tâches qui bloquent le défilement).', button: 'Afficher', run: () => WMX.activity?.open() },
      ],
    },
    {
      title: 'Données',
      desc: 'Historique de vos tirages, conservé sur cet ordinateur.',
      items: [
        { type: 'action', label: 'Historique par jour', desc: 'Paquets, cartes et raretés tirés chaque jour.', button: 'Exporter en CSV', run: () => WMX.stats.exportCsv() },
        { type: 'action', confirm: true, label: 'Réinitialiser les statistiques', desc: 'Remet à zéro le compteur du menu. L\u2019historique par jour est conservé.', button: 'Réinitialiser', run: () => WMX.stats.reset() },
      ],
    },
  ];

  // Menu de gauche : une page par thème, chacune regroupant une ou plusieurs parties ci-dessus (au lieu d'un seul long bloc à faire défiler).
  /** Ferme la fenêtre des Paramètres (avant d'ouvrir la présentation ou les nouveautés par-dessus). */
  const closeAll = () => document.querySelector('.wmx-modal--nav .wmx-close')?.click();
  const GROUPS = [
    { id: 'packs', label: 'Paquets', hint: 'Révélation, ouverture en parallèle, ouverture auto', sections: ['Révélation', 'Ouverture des paquets', 'Ouverture automatique'] },
    { id: 'auctions', label: 'Enchères', hint: 'Bulle, alertes, mises automatiques, surveillance', sections: ['Enchères', 'Mises automatiques'] },
    { id: 'sell', label: 'Vente', hint: 'Enchère rapide ⚡, assistant de vente', sections: ['Enchère rapide', 'Assistant de vente'] },
    { id: 'prices', label: 'Moyennes', hint: 'Où les afficher, et sous quelle forme', sections: ['Moyennes du marché'] },
    { id: 'cards', label: 'Aspect des cartes', hint: 'Style, description, attaque et défense', sections: ['Aspect des cartes'] },
    { id: 'data', label: 'Journal et données', hint: 'Journal d’activité, diagnostic, historique', sections: ['Présentation et nouveautés', 'Journal d’activité', 'Données', 'Extension'] },
  ];
  let lastGroup = 'packs';

  /**
   * Enregistre UNIQUEMENT les réglages donnés, par-dessus ce qui est déjà enregistré : un onglet resté ouvert avec d'anciens réglages
   * n'écrase plus ceux qu'un autre onglet a changés (l'assistant de vente se retrouvait ainsi désactivé sans que personne ne l'ait demandé).
   */
  WMX.updateSettings = async (patch) => {
    const stored = WMX.migrateSettings(await WMX.store.get('wmxSettings', {}));
    const next = { ...WMX.settings, ...stored, ...patch };
    Object.assign(WMX.settings, next);
    await WMX.store.set('wmxSettings', next);
    WMX.applySettings?.();
    window.dispatchEvent(new CustomEvent('wmx:settings')); // les pages se mettent à jour sans rechargement
  };

  /** Ouvre les réglages ; `sectionTitle` (ex. « Mises automatiques ») fait défiler jusqu'à cette partie et la met en évidence un instant. */
  WMX.openSettings = function openSettings(sectionTitle = '') {
    if (document.querySelector('.wmx-modal-backdrop')) return;
    const initial = { ...WMX.settings }; // pour ne sauvegarder que ce que l'utilisateur a réellement modifié
    let draft = { ...WMX.settings };
    const content = el('div', { class: 'wmx-modal-body wmx-set-page' });
    const nav = el('nav', { class: 'wmx-set-nav', 'aria-label': 'Rubriques des paramètres' });
    const visible = SECTIONS.filter((sec) => !sec.dev || devBuild());
    let group = GROUPS.find((g) => g.sections.includes(sectionTitle))?.id || lastGroup;

    /**
     * Pastille « ? » à côté du titre d'un réglage : le texte complet s'affiche dans une infobulle stylisée, au survol, au clavier (focus)
     * ou au clic (tactile). L'infobulle est placée par rapport à l'écran (la zone défilante des réglages la couperait), au-dessus de la pastille,
     * ou en dessous s'il n'y a pas la place.
     */
    const helpTip = (text) => {
      const b = el('button', { type: 'button', class: 'wmx-help', 'aria-label': 'Plus d’informations' }, '?');
      let tip = null;
      const hide = () => { tip?.remove(); tip = null; };
      const show = () => {
        if (tip) return;
        tip = el('div', { class: 'wmx-tip', role: 'tooltip' }, text);
        document.body.append(tip);
        const r = b.getBoundingClientRect();
        const w = Math.min(320, window.innerWidth - 16);
        tip.style.width = `${w}px`;
        const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
        tip.style.left = `${left}px`;
        tip.style.setProperty('--ax', `${Math.round(r.left + r.width / 2 - left)}px`); // la pointe reste sous la pastille, même infobulle décalée
        const h = tip.offsetHeight;
        const up = r.top - h - 8 > 8;
        tip.style.top = `${up ? r.top - h - 8 : r.bottom + 8}px`;
        tip.classList.add(up ? 'up' : 'down');
      };
      b.addEventListener('mouseenter', show);
      b.addEventListener('mouseleave', hide);
      b.addEventListener('focus', show);
      b.addEventListener('blur', hide);
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (tip) hide(); else show(); });
      b.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); hide(); } });
      return b;
    };

    /** Carte d'exemple pour l'aperçu de la forme des moyennes (mêmes classes que les vraies pastilles : le CSS des formes s'y applique). */
    const avgSample = () => el('div', { class: 'wmx-avgprev', style: '--wmx-rgb:250 204 21', 'aria-hidden': 'true' },
      el('span', { class: 'wmx-avgprev-art' }), el('b', { class: 'wmx-avgprev-rar' }, 'L'),
      el('div', { class: 'wmx-avgprev-info top-[45%]' }, el('strong', {}, 'Henri IV'), el('small', {}, 'roi de France')),
      el('span', { class: 'wmx-nt-price wmx-sample', 'data-trend': 'up' }, el('span', { class: 'wmx-pl' }, 'Moy. '), el('span', { class: 'wmx-pv' }, '3 247 W'), ' ',
        el('i', { class: 'wmx-age fresh' }, '✓'), el('span', { class: 'wmx-ptr up' }, el('b', { class: 'wmx-pa' }, '↗'), el('span', { class: 'wmx-pc' }, ' +11 %'))));
    const control = (it) => {
      if (it.type === 'avgStyle') { // liste + aperçu sur une carte d'exemple, mis à jour dès le choix (avant « Appliquer »)
        const card = avgSample();
        const s = el('select', { class: 'wmx-input wmx-select wmx-dd', 'data-key': it.key }, ...it.options.map(([v, l]) => el('option', { value: String(v) }, l)));
        const paint = () => { if (draft[it.key] && draft[it.key] !== 'pill') card.dataset.avgp = draft[it.key]; else delete card.dataset.avgp; };
        s.value = String(draft[it.key] || 'pill');
        s.addEventListener('change', () => { draft[it.key] = s.value; paint(); });
        paint();
        return el('div', { class: 'wmx-avgprev-ctl' }, s, card);
      }
      if (it.type === 'select') {
        const s = el('select', { class: 'wmx-input wmx-select wmx-dd', 'data-key': it.key }, ...it.options.map(([v, l]) => el('option', { value: String(v) }, l)));
        s.value = String(draft[it.key]);
        s.addEventListener('change', () => { draft[it.key] = it.number ? Number(s.value) : s.value; });
        return s;
      }
      if (it.type === 'rarityOrder') {
        // Raretés à vendre, dans l'ordre : la n°1 est traitée d'abord, puis la n°2… « Toutes les raretés » : aucune restriction. Valeur : codes séparés par des virgules (ex. « UR,SR »).
        const NAMES = { L: 'Légendaire', UR: 'Ultra rare', SR: 'Super rare', R: 'Rare', PC: 'Peu commune', C: 'Commune' };
        const wrap = el('div', { class: 'wmx-rord' });
        const get = () => [...new Set(String(draft[it.key] || '').split(/[\s,;]+/).map((x) => x.trim().toUpperCase()).filter((x) => NAMES[x]))];
        const set = (arr) => { draft[it.key] = arr.join(','); draw(); };
        const badge = (r) => el('b', { class: 'wmx-rord-r', style: `--rgb:${WMX.RARITY_RGB?.[r] || '160 175 168'}` }, r);
        const btn = (label, title, onClick, extra = {}) => { const b = el('button', { type: 'button', class: 'wmx-rord-btn', title, 'aria-label': title, ...extra }, label); b.addEventListener('click', onClick); return b; };
        const draw = () => {
          const ord = get();
          const rest = Object.keys(NAMES).filter((r) => !ord.includes(r));
          const mode = (label, on, onClick) => { const b = el('button', { type: 'button', class: 'wmx-seg-btn', 'aria-pressed': String(on) }, label); b.addEventListener('click', onClick); return b; };
          wrap.replaceChildren(
            el('div', { class: 'wmx-seg' }, mode('Toutes les raretés', !ord.length, () => set([])), mode('Seulement celles-ci', !!ord.length, () => { if (!ord.length) set(['L']); })),
            ...(ord.length ? [el('ol', { class: 'wmx-rord-list' }, ...ord.map((r, i) => el('li', {}, el('span', { class: 'wmx-rord-n' }, `n°${i + 1}`), badge(r), el('span', { class: 'wmx-rord-name' }, NAMES[r]),
              btn('↑', 'Monter', () => { const a = [...ord]; [a[i - 1], a[i]] = [a[i], a[i - 1]]; set(a); }, i ? {} : { disabled: '' }),
              btn('↓', 'Descendre', () => { const a = [...ord]; [a[i + 1], a[i]] = [a[i], a[i + 1]]; set(a); }, i < ord.length - 1 ? {} : { disabled: '' }),
              btn('×', 'Retirer de la liste', () => set(ord.filter((x) => x !== r))))))] : []),
            ...(ord.length && rest.length ? [el('div', { class: 'wmx-rord-add' }, el('small', {}, 'Ajouter :'), ...rest.map((r) => btn(r, `Ajouter ${NAMES[r]}`, () => set([...ord, r]), { class: 'wmx-rord-btn wmx-rord-plus' })))] : []));
        };
        draw();
        return wrap;
      }
      if (it.type === 'number') {
        const i = el('input', { class: 'wmx-input', type: 'number', min: String(it.min), max: String(it.max), step: String(it.step), value: String(draft[it.key]) });
        i.addEventListener('change', () => {
          const v = Number(i.value);
          if (Number.isFinite(v)) draft[it.key] = Math.min(it.max, Math.max(it.min, v));
          i.value = String(draft[it.key]);
        });
        return i;
      }
      if (it.type === 'tags') {
        // Menu déroulant à cases à cocher : les étiquettes réelles du compte (d'après l'inventaire), avec leur nombre de cartes.
        const chosen = () => String(draft[it.key] || '').split(',').map((s) => s.trim()).filter(Boolean);
        const known = () => {
          const m = new Map();
          for (const card of WMX.inventory?.items?.() || []) for (const t of card.tags || []) {
            const k = String(t.name).trim().toLowerCase();
            const e = m.get(k) || { name: String(t.name).trim(), n: 0 };
            e.n += 1; m.set(k, e);
          }
          for (const s of chosen()) if (!m.has(s.toLowerCase())) m.set(s.toLowerCase(), { name: s, n: 0 }); // étiquette choisie mais plus vue (inventaire pas chargé)
          return [...m.values()].sort((a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' }));
        };
        const label = () => { const c = chosen(); return c.length ? c.join(', ') : 'Choisir des étiquettes…'; };
        const btn = el('button', { class: 'wmx-input wmx-select wmx-tagbtn', type: 'button', 'aria-haspopup': 'listbox', title: 'Étiquettes de votre compte' }, label());
        const panel = el('div', { class: 'wmx-tagpanel', role: 'listbox', hidden: true });
        const drawPanel = () => {
          const list = known();
          panel.replaceChildren(...(list.length ? list.map((t) => {
            const cb = WMX.dom.checkbox({ checked: chosen().some((s) => s.toLowerCase() === t.name.toLowerCase()) });
            cb.addEventListener('change', () => {
              const rest = chosen().filter((s) => s.toLowerCase() !== t.name.toLowerCase());
              draft[it.key] = (cb.checked ? [...rest, t.name] : rest).join(', ');
              btn.textContent = label();
            });
            return el('label', { class: 'wmx-tagopt' }, cb, el('span', {}, t.name), el('small', {}, t.n ? String(t.n) : ''));
          }) : [el('p', { class: 'wmx-jempty' }, 'Aucune étiquette trouvée : l’inventaire est peut-être encore en cours de chargement.')]));
        };
        const wrap = el('div', { class: 'wmx-tagpick' }, btn, panel);
        // La liste est positionnée par rapport à l'écran (et non à la zone défilante des réglages, qui la coupait) : elle s'ouvre
        // vers le bas, ou vers le haut s'il y a plus de place, et sa hauteur s'adapte à l'espace disponible.
        const place = () => {
          const r = btn.getBoundingClientRect();
          const vh = window.innerHeight;
          const below = vh - r.bottom - 12;
          const above = r.top - 12;
          const up = below < 200 && above > below;
          Object.assign(panel.style, {
            left: `${r.left}px`, width: `${r.width}px`, maxHeight: `${Math.max(120, Math.min(320, up ? above : below))}px`,
            top: up ? 'auto' : `${r.bottom + 4}px`, bottom: up ? `${vh - r.top + 4}px` : 'auto',
          });
        };
        const closePanel = () => {
          panel.hidden = true;
          document.removeEventListener('mousedown', outside, true);
          window.removeEventListener('scroll', place, true);
          window.removeEventListener('resize', place);
        };
        const outside = (e) => { if (!wrap.contains(e.target)) closePanel(); };
        btn.addEventListener('click', () => {
          if (!panel.hidden) { closePanel(); return; }
          drawPanel(); panel.hidden = false; place();
          document.addEventListener('mousedown', outside, true);
          window.addEventListener('scroll', place, true);
          window.addEventListener('resize', place);
        });
        return wrap;
      }
      if (it.type === 'text') {
        const i = el('input', { class: 'wmx-input', type: 'text', value: String(draft[it.key] ?? ''), placeholder: 'VENTE' });
        i.addEventListener('input', () => { draft[it.key] = i.value; });
        return i;
      }
      if (it.type === 'toggle') {
        const b = el('button', { class: 'wmx-switch', role: 'switch', 'aria-checked': String(!!draft[it.key]) });
        b.addEventListener('click', () => {
          draft[it.key] = !draft[it.key]; b.setAttribute('aria-checked', String(draft[it.key]));
          // Réglages qui dépendent de cet interrupteur (showIf) : affichés seulement quand il est activé.
          b.closest('.wmx-rows')?.querySelectorAll('[data-show-if], [data-hide-if]').forEach((row) => { row.hidden = rowHidden(row.dataset.showIf, row.dataset.hideIf); });
        });
        return b;
      }
      const b = el('button', { class: 'wmx-btn wmx-btn--ghost' }, it.button);
      b.addEventListener('click', () => {
        if (it.confirm && !b.dataset.armed) { // deuxième clic requis pour confirmer
          b.dataset.armed = '1';
          b.textContent = 'Confirmer ?';
          b.classList.add('wmx-btn--danger');
          setTimeout(() => { delete b.dataset.armed; b.textContent = it.button; b.classList.remove('wmx-btn--danger'); }, 4000);
          return;
        }
        // Extension rechargée (mise à jour) sans actualiser l'onglet : cette copie est coupée de Chrome, ses actions ne marchent plus.
        if (!WMX.alive()) { WMX.toast?.('L’extension a été mise à jour : actualisez la page (F5) pour utiliser ce bouton.', 7000); return; }
        it.run();
        if (it.confirm) { delete b.dataset.armed; b.textContent = 'Fait'; b.classList.remove('wmx-btn--danger'); }
      });
      return b;
    };

    const rowHidden = (showIf, hideIf) => !!((showIf && !draft[showIf]) || (hideIf && draft[hideIf]));
    const render = () => {
      document.querySelectorAll('.wmx-tip').forEach((t) => t.remove()); // infobulle restée ouverte : elle part avec la page de réglages
      lastGroup = group;
      nav.replaceChildren(...GROUPS.filter((g) => visible.some((sec) => g.sections.includes(sec.title))).map((g) => {
        const b = el('button', { type: 'button', class: 'wmx-set-navbtn', 'aria-current': g.id === group ? 'page' : 'false' }, el('b', {}, g.label), el('small', {}, g.hint));
        b.addEventListener('click', () => { if (group === g.id) return; group = g.id; render(); content.scrollTop = 0; });
        return b;
      }));
      const g = GROUPS.find((x) => x.id === group) || GROUPS[0];
      content.replaceChildren(...visible.filter((sec) => g.sections.includes(sec.title)).map((sec) => el('section', { class: 'wmx-sec' },
        el('h3', {}, sec.title), el('p', {}, sec.desc),
        el('div', { class: 'wmx-rows' }, ...sec.items.map((it) => {
          const row = el('div', { class: `wmx-setrow${it.showIf ? ' wmx-setrow--sub' : ''}`, ...(it.showIf ? { 'data-show-if': it.showIf } : {}), ...(it.hideIf ? { 'data-hide-if': it.hideIf } : {}) },
            el('div', {}, (it.help ? el('div', { class: 'wmx-set-head' }, el('strong', {}, it.label), helpTip(it.help)) : el('strong', {}, it.label)), el('small', {}, it.desc)), control(it));
          if (it.showIf || it.hideIf) row.hidden = rowHidden(it.showIf, it.hideIf); // réglage dépendant : caché tant que son interrupteur est désactivé (showIf), ou dès qu'un autre est activé (hideIf)
          return row;
        })))));
    };
    render();

    const close = () => { backdrop.remove(); document.querySelectorAll('.wmx-tip').forEach((t) => t.remove()); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);

    const modal = el('div', { class: 'wmx-modal wmx-modal--nav', role: 'dialog', 'aria-label': 'Paramètres de l’extension' },
      el('header', {}, el('div', { class: 'wmx-set-title' }, WMX.dom.logo(34), el('div', {}, el('h2', {}, 'Paramètres de l’extension'), el('p', {}, 'Réglez uniquement ce dont vous avez besoin.'))),
        el('button', { class: 'wmx-close', title: 'Fermer', onclick: close }, '×')),
      el('div', { class: 'wmx-set-layout' }, nav, content),
      el('footer', {}, el('span', {}, 'Les changements s’appliquent avec « Appliquer ».'),
        el('div', {},
          el('button', { class: 'wmx-btn wmx-btn--ghost', onclick: () => { draft = { ...WMX.DEFAULTS }; render(); } }, 'Valeurs par défaut'),
          el('button', { class: 'wmx-btn wmx-btn--ghost', onclick: close }, 'Annuler'),
          el('button', { class: 'wmx-btn', onclick: () => {
            const changed = Object.fromEntries(Object.keys(draft).filter((k) => draft[k] !== initial[k]).map((k) => [k, draft[k]]));
            WMX.updateSettings(changed);
            close();
          } }, 'Appliquer'))));
    const backdrop = el('div', { class: 'wmx-modal-backdrop', onmousedown: (e) => { if (e.target === backdrop) close(); } }, modal);
    document.body.append(backdrop);
    if (sectionTitle) {
      const sec = [...content.querySelectorAll('section.wmx-sec')].find((s) => s.querySelector('h3')?.textContent === sectionTitle);
      if (sec) {
        sec.classList.add('wmx-sec-hl');
        sec.scrollIntoView?.({ block: 'start' });
        setTimeout(() => sec.classList.remove('wmx-sec-hl'), 2600);
      }
    }
  };
})();
