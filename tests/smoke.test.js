// Essais de fumée : exécutent vraiment le code de l'extension (jsdom + faux réseau) pour attraper les erreurs d'exécution.
const test = require('./parallel')('smoke', Number(process.env.WMX_TEST_CONCURRENCY) || 8);
const assert = require('node:assert/strict');
const { createEnv } = require('./harness');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (body, status = 200, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: { get: (k) => headers[k.toLowerCase()] ?? null }, json: async () => body, text: async () => JSON.stringify(body) });

const ME = 'me-1';
const inMin = (m) => new Date(Date.now() + m * 60000).toISOString();
const auction = (id, over = {}) => ({ id, status: 'active', card_id: `c-${id}`, snapshot_rarity: 'UR', base_amount: 10, current_bid: null, current_bidder_id: null, seller_id: ME, end_at: inMin(60),
  card: { wikipedia_title: `Carte ${id}`, rarity: 'UR', image_url: null }, ...over });

test('prix : validité 48 h / 96 h, cache et file prioritaire', async () => {
  const calls = [];
  const env = createEnv({ files: ['src/lib/namespace.js', 'src/lib/storage.js', 'src/lib/logic.js', 'src/lib/dom.js', 'src/features/stats.js', 'src/features/prices.js'],
    fetchImpl: async (u) => { calls.push(String(u)); return json({ summary: { UR: { average: 100, count: 12, latest: 90 } } }); } });
  const { WMX } = env;
  await WMX.prices.load();
  await WMX.prices.fetchOne('abc');
  assert.equal(calls.length, 1);
  assert.equal(WMX.prices.get('abc', 'UR').avg, 100);
  assert.equal(WMX.prices.fresh('abc'), true);
  env.close();
});

test('prix : un refus 429 provoque une pause puis une reprise, sans perdre de carte', async () => {
  let n = 0;
  const env = createEnv({ files: ['src/lib/namespace.js', 'src/lib/storage.js', 'src/lib/logic.js', 'src/lib/dom.js', 'src/features/stats.js', 'src/features/prices.js'],
    fetchImpl: async () => (++n === 1 ? json({}, 429, { 'retry-after': '0' }) : json({ summary: { R: { average: 5, count: 1, latest: 5 } } })) });
  const { WMX } = env;
  await WMX.prices.load();
  const t0 = Date.now();
  const r = await WMX.prices.fetchOne('x');
  assert.ok(r.summary, 'la requête finit par aboutir');
  assert.ok(Date.now() - t0 >= 5500, 'pause d\'au moins ~6 s après le refus');
  assert.equal(n, 2);
  env.close();
});

test('bulle des enchères : lignes, urgence, mise automatique et alerte', async () => {
  const urgent = auction('a1', { seller_id: 'other', current_bid: 5, current_bidder_id: ME, end_at: new Date(Date.now() + 90_000).toISOString() });
  const outbid = auction('a2', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: inMin(30) });
  const sale = auction('s1', { current_bid: 12, current_bidder_id: 'x' });
  const ended = auction('s2', { end_at: new Date(Date.now() - 4_000).toISOString() });
  const payload = { selling: [sale, ended], bidding: [urgent, outbid], won: [{ winner_id: ME }], history: [] };
  const env = createEnv({ fetchImpl: async () => json(payload) });
  const { w, WMX } = env;
  w.WMX.RARITY_RGB = w.WMX.RARITY_RGB || { C: '1 1 1', PC: '1 1 1', R: '1 1 1', SR: '1 1 1', UR: '1 1 1', L: '1 1 1' };
  for (const f of WMX.features) await f.init?.();
  await sleep(3400); // premier chargement (3 s)
  assert.equal(w.document.querySelector('.wmx-bubble').hidden, false);
  const pill = w.document.querySelector('.wmx-dial');
  assert.match(pill.textContent, /2 mises/);
  assert.match(pill.textContent, /1 vente/);
  assert.equal(pill.querySelector('.wmx-auc-warn').hidden, false, 'pastille ⚠ pour l\'enchère sous 2 min');
  assert.ok(pill.classList.contains('alert'));
  assert.notEqual(pill.querySelector('.wmx-dial-ring').style.stroke, '', 'anneau coloré selon le temps restant');
  pill.click();
  await sleep(100);
  const rows = [...w.document.querySelectorAll('.wmx-auc-row')];
  assert.equal(rows.length, 4);
  assert.ok(rows.some((r) => r.classList.contains('urgent')));
  assert.equal(w.document.querySelectorAll('.wmx-auc-cancel').length, 0, 'ni vente avec mise, ni vente terminée n\'a de bouton Annuler');
  assert.ok(w.document.querySelector('.wmx-auc-time.ended'));
  // formulaire de mise automatique
  const row = rows.find((r) => /Carte a2/.test(r.textContent));
  row.querySelector('.wmx-auc-autobtn').click();
  const form = w.document.querySelector('.wmx-auc-auto');
  assert.ok(form, 'formulaire ouvert');
  const pick = (label) => [...w.document.querySelectorAll('.wmx-auc-auto .wmx-seg-btn')].find((b) => b.textContent.trim() === label);
  pick('Sous un délai avant la fin').click();
  const info = w.document.querySelector('.wmx-auc-auto .wmx-info');
  assert.match(info.title, /je surenchéris à chaque fois que quelqu’un d’autre me dépasse/, 'l\'explication est dans une infobulle');
  assert.equal([...w.document.querySelectorAll('.wmx-auc-auto small')].some((s) => /je surenchéris/.test(s.textContent)), false, 'et plus en texte dans le formulaire');
  const amount = w.document.querySelector('.wmx-auc-auto .wmx-auc-num');
  amount.value = '45';
  amount.dispatchEvent(new w.Event('input', { bubbles: true }));
  pick('Selon la moyenne').click();
  pick('+30 %').click();
  assert.match(w.document.querySelector('.wmx-auc-preview').textContent, /[Mm]oyenne|Plafond/);
  w.document.querySelector('.wmx-auc-auto .wmx-btn:not(.wmx-btn--ghost)').click();
  await sleep(50);
  assert.match(w.document.querySelector('.wmx-auc-autotag').textContent, /Auto · sous 45 s · max moy\. \+30 %/);
  assert.deepEqual(Object.values(env.mem.autoBids)[0], { mode: 'time', secs: 45, capMode: 'avg', capPct: 30 });
  env.close();
});

test('révélation : couronnes seulement quand tous les prix sont connus', async () => {
  const env = createEnv({ files: ['src/lib/namespace.js', 'src/lib/storage.js', 'src/lib/logic.js', 'src/lib/dom.js', 'src/features/stats.js', 'src/features/card-detail.js', 'src/features/reveal.js', 'src/features/prices.js'],
    fetchImpl: async (u) => {
      const id = String(u).match(/cards\/([^/]+)\//)[1];
      return json({ summary: { C: { average: Number(id.slice(1)) * 10, count: 1, latest: 1 } } });
    } });
  const { w, WMX } = env;
  WMX.settings = { speed: 'instant', images: false };
  WMX.quick = undefined;
  const cards = Array.from({ length: 10 }, (_, i) => ({ id: `k${i + 1}`, wikipedia_title: `T${i + 1}`, rarity: 'commun' }));
  await WMX.prices.load();
  const s = WMX.revealSession();
  s.addPack(cards.slice(0, 5));
  s.addPack(cards.slice(5));
  await s.finish();
  assert.equal(w.document.querySelectorAll('.wmx-crown').length, 0, 'pas de couronne tant que les prix manquent');
  for (let i = 0; i < 60 && w.document.querySelectorAll('.wmx-crown').length < 2; i++) await sleep(200);
  const crowns = [...w.document.querySelectorAll('.wmx-crown')];
  assert.equal(crowns.length, 1 + 1, '10 cartes : 2 couronnes');
  assert.match(crowns.find((c) => c.dataset.rank === '1').parentElement.textContent, /T10/);
  await sleep(300);
  const st = await WMX.stats.get();
  assert.equal(st.valuedPacks, 2);
  assert.equal(st.value, (1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10) * 10);
  env.close();
});

/** Page d'enchère factice (champ « Montant de la mise » + bouton « Miser ») injectée à la place du cadre invisible. */
function fakeBidPages(w, min, stuck = [], balance = null) {
  const { JSDOM } = require('jsdom');
  const clicks = [];
  const orig = w.document.createElement.bind(w.document);
  w.document.createElement = (tag, ...rest) => {
    const n = orig(tag, ...rest);
    if (String(tag).toLowerCase() === 'iframe') {
      const d = new JSDOM(`<body>${balance != null ? `<div>Votre solde : ${balance} wikibidous</div>` : ''}<input aria-label="Montant de la mise" type="number" min="${min}"><button>Miser</button></body>`).window.document;
      d.querySelector('button').addEventListener('click', () => clicks.push(d.querySelector('input').value));
      const blank = new JSDOM('<body></body>').window.document; // page qui ne se charge pas : jamais de champ de mise
      Object.defineProperty(n, 'contentDocument', { get: () => (stuck.some((s) => String(n.getAttribute('src') || '').includes(s)) ? blank : d) });
    }
    return n;
  };
  return clicks;
}

async function bubbleEnv(rule, { min = 7, bidding }) {
  const payload = { selling: [], bidding, won: [{ winner_id: ME }], history: [] };
  const env = createEnv({ fetchImpl: async () => json(payload) });
  const { w, WMX } = env;
  const clicks = fakeBidPages(w, min);
  env.mem.autoBids = rule;
  for (const f of WMX.features) await f.init?.();
  return { env, clicks, payload };
}

test('mise automatique « dès surenchère » : mise exactement le minimum, une seule fois dans le délai de 6 s', async () => {
  const a = auction('b1', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: inMin(60) });
  const { env, clicks } = await bubbleEnv({ b1: { mode: 'outbid' } }, { bidding: [a] });
  await sleep(6500);
  assert.deepEqual(clicks, ['7'], 'une mise de 7 (le minimum affiché par la page) et pas de doublon');
  env.close();
});

test('mise automatique « à X secondes » : rien tant que le moment n\'est pas venu', async () => {
  const a = auction('b2', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: inMin(60) });
  const { env, clicks } = await bubbleEnv({ b2: { mode: 'time', secs: 30 } }, { bidding: [a] });
  await sleep(5500);
  assert.deepEqual(clicks, []);
  env.close();
});

test('mise automatique : jamais si on mène déjà, et le plafond arrête la règle', async () => {
  const mine = auction('b3', { seller_id: 'other', current_bid: 8, current_bidder_id: ME, end_at: inMin(60) });
  const r1 = await bubbleEnv({ b3: { mode: 'outbid' } }, { bidding: [mine] });
  await sleep(5500);
  assert.deepEqual(r1.clicks, []);
  r1.env.close();

  const rival = auction('b4', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: inMin(60) });
  const r2 = await bubbleEnv({ b4: { mode: 'outbid', cap: 5 } }, { bidding: [rival], min: 7 });
  await sleep(6500);
  assert.deepEqual(r2.clicks, [], 'minimum 7 > plafond 5 : aucune mise');
  assert.equal(r2.env.mem.autoBids.b4?.overNotified, true, 'la règle reste, marquée au-dessus du plafond');
  r2.env.close();
});

/** Environnement « veille » : enchères détaillées par identifiant (GET /api/marketplace/{id}), aucune mise à moi, pages de mise factices (minimum `min`). */
async function watchEnv({ rules = {}, auctions = [], min = 7, route = '', body = '', delay = 0, stuck = [], balance = null }) {
  const byId = Object.fromEntries(auctions.map((a) => [a.id, a]));
  const payload = { auctions, selling: [], bidding: [], won: [{ winner_id: ME }], history: [] };
  const env = createEnv({ fetchImpl: async (u) => {
    if (/\/(sales|price-history)/.test(String(u))) return json({ summary: { UR: { average: 20, count: 12, latest: 20 } } }); // moyenne du marché : 20 W
    const m = String(u).match(/\/api\/marketplace\/([\w-]+)/);
    if (m && delay) await sleep(delay); // jeu lent : chaque lecture d'une enchère prend `delay` ms
    return m ? (byId[m[1]] ? json({ auction: byId[m[1]] }) : json({}, 404)) : json(payload);
  } });
  const { w, WMX } = env;
  if (route) w.history.pushState({}, '', route);
  if (body) w.document.body.innerHTML = body;
  const clicks = fakeBidPages(w, min, stuck, balance);
  env.mem.autoBids = rules;
  WMX.settings.autoCapMode = 'abs'; WMX.settings.autoCapW = 1000; // plafond large par défaut (chaque test règle le sien au besoin)
  for (const f of WMX.features) await f.init?.();
  return { env, w, WMX, clicks };
}

test('fiche de carte : annuler un chargement lent le coupe aussitôt (le cadre jamais prêt ne bloque rien), sans notification de chargement', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  // Ouverture directe : un signal annulé arrête l'attente du cadre (ici il ne sera jamais prêt : jsdom ne charge pas la Collection).
  const sig = WMX.sheet.signal();
  const p = WMX.sheet.openInFrame({ wikipedia_title: 'A', rarity: 'C' }, 'view', sig);
  await sleep(200);
  sig.cancel();
  const r = await Promise.race([p, sleep(1500).then(() => 'trop lent')]);
  assert.equal(r?.error, 'cancelled', 'annulée en moins de 1,5 s au lieu d\'attendre le cadre');

  // Clic sur une carte, puis sur une autre pendant le chargement : la première est abandonnée, la seconde prend la main.
  const a = { wikipedia_title: 'Carte A', rarity: 'C' };
  const b = { wikipedia_title: 'Carte B', rarity: 'C' };
  WMX.openCardDetail(a);
  await sleep(500);
  assert.match(w.document.querySelector('.wmx-pre')?.textContent || '', /Carte A/, 'aperçu de la carte A');
  assert.equal(w.document.querySelectorAll('.wmx-note').length, 0, 'aucune notification de chargement : l\'aperçu suffit');
  WMX.openCardDetail(b);
  await sleep(900);
  const pre = w.document.querySelector('.wmx-pre')?.textContent || '';
  assert.match(pre, /Carte B/, 'la seconde carte s\'ouvre sans attendre la première');
  assert.ok(!/Carte A/.test(pre), 'la première est abandonnée');
  assert.equal(w.document.querySelectorAll('.wmx-note').length, 0);
  // Fermer l'aperçu (×) puis recliquer sur la même carte : possible tout de suite.
  w.document.querySelector('.wmx-pre .wmx-close').click();
  await sleep(300);
  assert.equal(w.document.querySelector('.wmx-pre'), null, 'aperçu fermé');
  WMX.openCardDetail(b);
  await sleep(900);
  assert.match(w.document.querySelector('.wmx-pre')?.textContent || '', /Carte B/, 'on peut rouvrir la même carte après avoir annulé');
  env.close();
});

test('veille (« Surveiller ») : rien n\'est misé avant le dernier moment, puis une seule mise du minimum', async () => {
  const a = auction('w1', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: new Date(Date.now() + 33000).toISOString() });
  const { env, clicks } = await watchEnv({ auctions: [a], rules: { w1: { mode: 'time', secs: 30, capMode: 'abs', cap: 20, watch: true } } });
  await sleep(2500);
  assert.deepEqual(clicks, [], 'avant le délai : aucune mise');
  await sleep(4500);
  assert.deepEqual(clicks, ['7'], 'sous 30 s : une mise du minimum proposé par le jeu');
  env.close();
});

test('tableau de bord : courbe avec axes et valeurs, tableau jour par jour, prix chargés comptés avec les cartes sans vente', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  // Trois jours d'historique juste avant aujourd'hui (le graphique couvre les 30 derniers jours : des dates fixes finissaient par en sortir).
  const ago = (n) => new Date(Date.now() - n * 86400000);
  env.mem.valueHistory = {
    [ago(3).toLocaleDateString('sv-SE')]: { value: 10000, priced: 80, loaded: 90, total: 100 },
    [ago(2).toLocaleDateString('sv-SE')]: { value: 12500, priced: 90, loaded: 100, total: 100 },
    [ago(1).toLocaleDateString('sv-SE')]: { value: 11800, priced: 95, loaded: 100, total: 100 },
  };
  WMX.features.find((f) => f.name === 'dashboard').init();
  await WMX.dashboard.show('collection');
  await sleep(300);
  const svg = w.document.querySelector('.wmx-vchart');
  assert.ok(svg, 'courbe affichée');
  const labels = [...svg.querySelectorAll('text')].map((t) => t.textContent);
  assert.ok(labels.includes('W'), 'unité sur l’axe vertical');
  assert.ok(labels.some((l) => /^\d{2}\/\d{2}$/.test(l)), 'dates sur l’axe horizontal');
  assert.ok(labels.some((l) => /\d/.test(l) && l !== 'W' && !l.includes('/')), 'valeurs graduées sur l’axe vertical');
  assert.equal(svg.querySelectorAll('.dot').length, 3, 'un point par jour (valeur et date au survol)');
  const rows = [...w.document.querySelectorAll('.wmx-vtable tbody tr')];
  assert.equal(rows.length, 3, 'un tableau avec une ligne par jour');
  assert.ok(rows[0].textContent.includes(ago(1).toLocaleDateString('fr-FR')), 'du plus récent au plus ancien');
  assert.match(rows[0].textContent, /−\s?700\s?W/, 'écart au jour précédent');
  assert.match(w.document.querySelector('.wmx-vstats').textContent, /Variation/);
  const metrics = w.document.querySelector('.wmx-metrics').textContent;
  assert.ok(!/exemplaires/.test(metrics), 'pas de répétition du nombre d’exemplaires sous « Cartes uniques »');
  env.close();
});

test('tableau de bord : « prix chargés » inclut les cartes sans vente', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { WMX } = env;
  const t = WMX.inventory.totals();
  assert.ok('loaded' in t && t.loaded >= t.priced, 'le total compte les prix chargés, avec ou sans vente');
  env.close();
});

test('veille : les lectures des enchères surveillées se font en parallèle, et le bouton « Surveiller » répond aussitôt même si le jeu est lent', async () => {
  const mk = (id) => auction(id, { seller_id: 'other', base_amount: 50, end_at: inMin(90) });
  const auctions = ['p1', 'p2', 'p3', 'p4'].map(mk);
  const rule = { mode: 'time', secs: 30, capMode: 'abs', cap: 1000, watch: true };
  const { env, WMX } = await watchEnv({ auctions, delay: 400, rules: { p1: rule, p2: rule, p3: rule, p4: rule } });
  const t0 = Date.now();
  await WMX.auctions.refresh();
  const took = Date.now() - t0;
  assert.ok(took < 1100, `4 veilles lues en parallèle (environ 0,4 s), pas l'une après l'autre (environ 1,6 s) : ${took} ms`);
  env.close();

  // Bouton « Surveiller » : « Surveillée » apparaît tout de suite, sans attendre la lecture (1,5 s) de l'enchère.
  const slow = await watchEnv({ auctions: [mk('m9')], route: '/marketplace', body: '<a class="card-frame block" href="/marketplace/m9"><div>m9</div></a>', delay: 1500 });
  for (let i = 0; i < 60 && !slow.w.document.querySelector('.wmx-mk-watch'); i++) await sleep(150);
  const btn = slow.w.document.querySelector('.wmx-mk-watch');
  btn.click();
  await sleep(250);
  assert.match(btn.textContent, /Surveillée/, 'état immédiat');
  assert.equal(btn.disabled, false, 'jamais grisé pendant la lecture');
  await sleep(1800); // la lecture lente se termine avant la fin du test (sinon l'exécuteur signale une activité après le test)
  slow.env.close();
});

test('bulle des enchères : interrupteur « Afficher les enchères au-dessus de mon plafond » (mémorisé), la colonne reste pour les réafficher', async () => {
  const cheap = auction('o1', { seller_id: 'other', base_amount: 10, current_bid: 12, current_bidder_id: 'rival', end_at: inMin(30) });
  const dear = auction('o2', { seller_id: 'other', base_amount: 50, current_bid: 60, current_bidder_id: 'rival', end_at: inMin(30) });
  const rule = { mode: 'time', secs: 30, capMode: 'abs', cap: 20, watch: true }; // plafond 20 W : o1 (12 W) reste sous, o2 (60 W) est au-dessus
  const { env, w, WMX } = await watchEnv({ auctions: [cheap, dear], rules: { o1: rule, o2: { ...rule } } });
  await WMX.auctions.refresh();
  w.document.querySelector('.wmx-dial').click();
  await sleep(100);
  const rows = () => w.document.querySelectorAll('.wmx-auc-row').length;
  const toggle = () => w.document.querySelector('.wmx-auc-toggle');
  assert.equal(rows(), 2, 'par défaut, tout est affiché');
  assert.match(toggle().textContent, /Afficher les enchères au-dessus de mon plafond \(1\)/);
  assert.match(w.document.querySelector('.wmx-auc-row.over')?.textContent || '', /Plafond dépassé/, 'la ligne dit pourquoi');
  assert.equal(toggle().getAttribute('aria-checked'), 'true');
  toggle().click();
  await sleep(50);
  assert.equal(rows(), 1, 'au-dessus du plafond masquée : on ne garde que ce qui reste intéressant');
  assert.equal(toggle().getAttribute('aria-checked'), 'false');
  assert.equal(env.mem.auctionShowOver, false, 'choix mémorisé');
  toggle().click();
  await sleep(50);
  assert.equal(rows(), 2, 'réaffichée');
  // Une enchère simplement dépassée par un rival (sous le plafond) n'est PAS concernée : elle reste affichée.
  const lost = { id: 'l1', status: 'active', card: { wikipedia_title: 'Surenchérie', rarity: 'C' }, end_at: inMin(30), base_amount: 5, current_bid: 9, current_bidder_id: 'rival' };
  WMX.auctions.state().bidding = [lost];
  toggle().click();
  await sleep(50);
  assert.ok(w.document.body.textContent.includes('Surenchérie'), 'surenchérie par un rival mais sans plafond dépassé : toujours visible');
  env.close();
});

test('mises automatiques : une page qui ne se charge pas ne bloque plus les autres (en parallèle, attente bornée par le temps restant)', async () => {
  const soon = new Date(Date.now() + 22000).toISOString();
  const a1 = auction('stuck1', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: soon });
  const a2 = auction('fine1', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: soon });
  const rule = { mode: 'time', secs: 30, capMode: 'abs', cap: 1000, watch: true };
  const { env, clicks } = await watchEnv({ auctions: [a1, a2], rules: { stuck1: rule, fine1: rule }, stuck: ['stuck1'] });
  await sleep(8000);
  assert.equal(clicks.length, 1, 'l’enchère dont la page est chargée est misée, sans attendre celle dont la page est bloquée');
  env.close();
});

test('enchères au-dessus du plafond : pas de page préchargée (réservée aux enchères encore intéressantes), mais toujours dans la bulle', async () => {
  const mk = (id, bid) => auction(id, { seller_id: 'other', current_bid: bid, current_bidder_id: 'rival', end_at: inMin(1) });
  const rule = { mode: 'time', secs: 30, capMode: 'abs', cap: 20, watch: true }; // plafond 20 W
  const { env, w, WMX } = await watchEnv({ auctions: [mk('dear1', 500), mk('good1', 8), mk('good2', 9)], rules: { dear1: rule, good1: { ...rule }, good2: { ...rule } } });
  await WMX.auctions.refresh();
  await sleep(100);
  const framed = [...w.document.querySelectorAll('iframe.wmx-sheet-frame')].map((f) => f.getAttribute('src') || '').join(' ');
  assert.ok(framed.includes('good1') && framed.includes('good2'), 'pages préchargées pour les enchères encore intéressantes');
  assert.ok(!framed.includes('dear1'), 'aucune page préchargée pour celle qui dépasse le plafond');
  w.document.querySelector('.wmx-dial').click();
  await sleep(100);
  assert.match(w.document.querySelector('.wmx-bubble-panel').textContent, /Plafond dépassé/, 'mais elle reste suivie dans la bulle');
  env.close();
});

test('fluidité : les modifications faites par l’extension elle-même ne relancent pas les balayages de la page', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  w.document.documentElement.classList.add('wmx-calm'); // <html> porte des classes wmx- : il ne doit rien rendre « interne »
  w.document.body.innerHTML = '<div class="game"><span class="x">jeu</span></div><div class="wmx-mk"><b>moy</b></div><div class="wmx-notes"><div class="wmx-note">n</div></div>';
  const q = (s) => w.document.querySelector(s);
  assert.equal(WMX.dom.foreign([{ target: q('.x') }]), true, 'une modification du jeu est traitée');
  assert.equal(WMX.dom.foreign([{ target: q('.x').firstChild }]), true, 'y compris un texte du jeu');
  assert.equal(WMX.dom.foreign([{ target: q('.wmx-mk b') }]), false, 'dans la pastille de moyenne de l’extension : ignorée');
  assert.equal(WMX.dom.foreign([{ target: q('.wmx-note') }]), false, 'dans une notification : ignorée');
  assert.equal(WMX.dom.foreign([{ target: q('.wmx-mk b') }, { target: q('.x') }]), true, 'un mélange : traité dès qu’une modification vient du jeu');
  env.close();
});

test('marché : les boutons « Miser / Surveiller » ne sont pas réécrits quand rien ne change (défilement fluide)', async () => {
  const a = auction('m1', { seller_id: 'other', base_amount: 50, end_at: inMin(90) });
  const { env, w } = await watchEnv({ auctions: [a], route: '/marketplace', body: '<a class="card-frame block" href="/marketplace/m1"><div>m1</div></a>' });
  for (let i = 0; i < 60 && !w.document.querySelector('.wmx-mk-acts'); i++) await sleep(150);
  await sleep(1200); // les prix et la mise en page finissent d'arriver
  const acts = w.document.querySelector('.wmx-mk-acts');
  assert.ok(acts, 'boutons présents');
  let n = 0;
  const mo = new w.MutationObserver((ms) => { n += ms.length; });
  mo.observe(acts, { childList: true, subtree: true, characterData: true, attributes: true });
  for (let i = 0; i < 6; i++) w.dispatchEvent(new w.CustomEvent('wmx:bids')); // les mises sont relues toutes les quelques secondes : l'événement est fréquent
  await sleep(700);
  mo.disconnect();
  assert.equal(n, 0, 'aucune écriture : un texte identique réécrit relance tous les observateurs de la page');
  env.close();
});

test('activité en direct : requêtes comptées par type, pages cachées et surveillances listées, accessible depuis les réglages', async () => {
  const a = auction('ac1', { seller_id: 'other', base_amount: 10, end_at: inMin(1) }); // 10 W : sous le plafond de 20 W
  const b = auction('ac2', { seller_id: 'other', current_bid: 500, current_bidder_id: 'rival', end_at: inMin(1) });
  const rule = { mode: 'time', secs: 30, capMode: 'abs', cap: 20, watch: true };
  const { env, w, WMX } = await watchEnv({ auctions: [a, b], rules: { ac1: rule, ac2: { ...rule } } });
  await WMX.auctions.refresh();
  await w.fetch('/api/marketplace?page=1&limit=50&mine=1');
  await w.fetch('/api/marketplace/cards/k1/sales?scope=summary');
  const s = WMX.activity.snapshot();
  assert.ok(s.fetches60 >= 4, 'les requêtes de l’extension sont comptées (lectures des enchères surveillées comprises)');
  assert.ok(s.byKind['enchères (listes)'] >= 1 && s.byKind['prix du marché'] >= 1, 'classées par type');
  assert.equal(s.auctions.watching, 2, 'deux enchères surveillées');
  assert.equal(s.auctions.watchOver, 1, 'dont une au-dessus du plafond');
  assert.equal(s.auctions.frames.length, 1, 'une seule page cachée : celle de l’enchère encore intéressante');
  assert.equal(s.auctions.frames[0].title, 'Carte ac1');
  WMX.openSettings('Journal d’activité');
  const row = [...w.document.querySelectorAll('.wmx-setrow')].find((r) => /Activité en direct/.test(r.textContent));
  assert.ok(row, 'entrée dans les réglages');
  row.querySelector('button').click();
  await sleep(300);
  const win = w.document.querySelector('.wmx-actwin');
  assert.ok(win, 'fenêtre ouverte');
  assert.match(win.textContent, /Pages du jeu cachées : 1/);
  assert.match(win.textContent, /Enchères surveillées/);
  assert.match(win.textContent, /Requêtes envoyées au jeu/);
  assert.match(win.textContent, /Fluidité de la page/);
  win.querySelector('.wmx-close').click();
  assert.equal(w.document.querySelector('.wmx-actwin'), null, 'se ferme proprement');
  env.close();
});

test('bulle des enchères : l’interrupteur « au-dessus de mon plafond » est toujours affiché, même sans enchère concernée ni sans aucune enchère', async () => {
  const fine = { id: 'f1', status: 'active', card: { wikipedia_title: 'Normale', rarity: 'C' }, end_at: inMin(30), base_amount: 5, current_bid: 6, current_bidder_id: ME };
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [fine], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  WMX.features.find((x) => x.name === 'auctions').init();
  await WMX.auctions.refresh();
  w.document.querySelector('.wmx-dial').click();
  await sleep(100);
  assert.match(w.document.querySelector('.wmx-auc-toggle')?.textContent || '', /Afficher les enchères au-dessus de mon plafond \(0\)/, 'affiché avec 0 enchère concernée');
  WMX.auctions.state().bidding = []; // plus aucune enchère : la bulle se réduit à une note
  WMX.auctions.refresh = WMX.auctions.refresh;
  w.document.querySelector('.wmx-dial').click(); await sleep(50); w.document.querySelector('.wmx-dial').click(); await sleep(150);
  assert.ok(w.document.querySelector('.wmx-auc-toggle'), 'toujours là quand il n’y a aucune enchère');
  env.close();
});

test('mises automatiques : solde insuffisant affiché sur la page → aucun clic, raison claire (au lieu de « non confirmée »)', async () => {
  const soon = new Date(Date.now() + 20000).toISOString();
  const a = auction('bal1', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: soon });
  const rule = { mode: 'time', secs: 30, capMode: 'abs', cap: 1000, watch: true };
  const { env, w, clicks } = await watchEnv({ auctions: [a], rules: { bal1: rule }, min: 70, balance: '5' });
  await sleep(6500);
  assert.deepEqual(clicks, [], 'aucune mise envoyée : le jeu la refuserait');
  assert.match(w.document.body.textContent, /Solde insuffisant/);
  assert.match(w.document.body.textContent, /il vous reste 5 W/);
  env.close();
});

test('mises automatiques : une page qui ne se charge pas n’est pas retentée en boucle toutes les 4 s', async () => {
  const soon = new Date(Date.now() + 25000).toISOString();
  const a = auction('slow1', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: soon });
  const rule = { mode: 'time', secs: 30, capMode: 'abs', cap: 1000, watch: true };
  const { env, WMX } = await watchEnv({ auctions: [a], rules: { slow1: rule }, stuck: ['slow1'] });
  const errors = [];
  const add = WMX.journal.add.bind(WMX.journal);
  WMX.journal.add = (scope, text, level) => { if (/ne s’est pas chargée/.test(text)) errors.push(Date.now()); return add(scope, text, level); };
  // fin d'enchère toujours repoussée de quelques secondes (comme quand le jeu prolonge une enchère misée dans les dernières secondes)
  const push = setInterval(() => { a.end_at = new Date(Date.now() + 5000).toISOString(); }, 500);
  await sleep(20000);
  clearInterval(push);
  assert.ok(errors.length >= 1 && errors.length <= 2, `au plus deux essais en 20 s (attente d'au moins 8 s, puis recul) : ${errors.length}`);
  env.close();
});

test('mise automatique au-dessus du plafond : une seule ligne au journal, pas de nouvel essai chaque seconde quand la page est libérée', async () => {
  // cap1 : mise actuelle 8 > plafond 5 : sa page est libérée, et la règle ne doit pas croire le minimum inconnu (= sous le plafond).
  // cap2 : mise actuelle 4 (borne basse 5 = plafond) mais la page demande 9 : il faut se souvenir du 9 une fois la page libérée.
  const a = auction('cap1', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: inMin(60) });
  const b = auction('cap2', { seller_id: 'other', current_bid: 4, current_bidder_id: 'rival', end_at: inMin(61) });
  const rule = { mode: 'outbid', capMode: 'abs', cap: 5 };
  const { env, clicks } = await bubbleEnv({ cap1: { ...rule }, cap2: { ...rule } }, { bidding: [a, b], min: 9 });
  const lines = [];
  const add = env.WMX.journal.add.bind(env.WMX.journal);
  env.WMX.journal.add = (scope, text, level) => { if (/plafond/.test(text)) lines.push(text); return add(scope, text, level); };
  await sleep(12000);
  assert.deepEqual(clicks, [], 'rien n’est misé');
  assert.ok(lines.filter((l) => /cap1/.test(l)).length <= 1, `au plus une ligne « au-dessus du plafond » en 12 s pour cap1 : ${lines}`);
  assert.equal(lines.filter((l) => /cap2/.test(l)).length, 1, `une seule ligne pour cap2 : ${lines}`);
  assert.equal(env.mem.autoBids.cap1?.overNotified, true);
  assert.equal(env.mem.autoBids.cap2?.overNotified, true);
  env.close();
});

test('mise automatique : une enchère terminée (page sans champ de mise) n’est pas signalée comme page non chargée ni retentée', async () => {
  const soon = new Date(Date.now() + 20000).toISOString();
  const a = auction('end1', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: soon });
  const payload = { selling: [], bidding: [a], won: [{ winner_id: ME }], history: [] };
  const env = createEnv({ fetchImpl: async (u) => (/\/api\/marketplace\/end1/.test(String(u)) ? json({ auction: { ...a, status: 'ended' } }) : json(payload)) });
  const { w, WMX } = env;
  const clicks = fakeBidPages(w, 9, ['end1']);
  env.mem.autoBids = { end1: { mode: 'time', secs: 30 } };
  const errs = []; const ends = [];
  const add = WMX.journal.add.bind(WMX.journal);
  WMX.journal.add = (scope, text, level) => { if (/ne s’est pas chargée/.test(text)) errs.push(text); if (/terminée/.test(text)) ends.push(text); return add(scope, text, level); };
  for (const f of WMX.features) await f.init?.();
  await sleep(19000);
  assert.deepEqual(clicks, []);
  assert.equal(errs.length, 0, 'pas d’erreur « page non chargée » pour une enchère finie');
  assert.equal(ends.length, 1, 'une ligne « enchère terminée »');
  env.close();
});

test('veille : un prix déjà au-dessus du plafond arrête la veille sans rien miser, et on prévient', async () => {
  const a = auction('w2', { seller_id: 'other', current_bid: 30, current_bidder_id: 'rival', end_at: inMin(60) });
  const { env, w, clicks } = await watchEnv({ auctions: [a], rules: { w2: { mode: 'time', secs: 30, capMode: 'abs', cap: 20, watch: true } } });
  await sleep(5000);
  assert.deepEqual(clicks, []);
  assert.equal(env.mem.autoBids.w2?.overNotified, true, 'la veille reste (marquée au-dessus du plafond), elle n’est plus supprimée');
  assert.match(w.document.body.textContent, /Prix au-dessus de votre plafond/);
  assert.match(w.document.body.textContent, /Modifier le plafond/, 'avec un bouton vers les réglages');
  assert.match(w.document.body.textContent, /prochaine mise doit être d’au moins 31 W \(prix actuel : 30 W\)/, 'on distingue la mise minimum du prix actuel');
  env.close();
});

test('veille : un prix déjà au-dessus du plafond ouvre la fenêtre « jusqu’à combien ? » (moyenne ± % ou valeur fixe), pour cette enchère seulement ; le choix est mémorisé et reproposé', async () => {
  const a = auction('w5', { seller_id: 'other', current_bid: 30, current_bidder_id: 'rival', end_at: inMin(60) }); // mise minimale 31 W, moyenne 20 W
  const b = auction('w6', { seller_id: 'other', current_bid: 40, current_bidder_id: 'rival', end_at: inMin(60) }); // mise minimale 41 W
  const { env, w, WMX } = await watchEnv({ auctions: [a, b] });
  WMX.settings.autoCapMode = 'avg'; WMX.settings.autoCapPct = -10; // plafond habituel : moyenne (20 W) −10 % = 18 W
  const dlg = async () => { for (let i = 0; i < 60 && !w.document.querySelector('.wmx-wc'); i++) await sleep(100); return w.document.querySelector('.wmx-wc'); };
  const type = (input, v) => { input.value = String(v); input.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const seg = (label) => [...w.document.querySelectorAll('.wmx-wc .wmx-wc-seg button')].find((x) => x.textContent === label);
  const okBtn = () => [...w.document.querySelectorAll('.wmx-wc .wmx-dlg-row button')].find((x) => x.textContent === 'Surveiller');

  // 1) Moyenne ± % : la fenêtre s'ouvre dans un état valide (pourcentage juste suffisant), on choisit +80 %.
  const p1 = WMX.auctions.toggleWatch('w5', 'Carte w5');
  const d1 = await dlg();
  assert.ok(d1, 'fenêtre de confirmation');
  assert.match(d1.textContent, /Prix actuel\s*30 W/);
  assert.match(d1.textContent, /Mise min\. 31 W/, 'mise minimale sous le prix actuel');
  assert.match(d1.textContent, /Moyenne\s*20 W/);
  assert.equal(d1.querySelector('.wmx-wc-pill').textContent, '+50 %', 'écart avec la moyenne');
  assert.ok(d1.querySelector('.wmx-wc-pill').classList.contains('up'), 'au-dessus de la moyenne : orange');
  assert.match(d1.textContent, /Plafond pour cette enchère seulement/);
  assert.doesNotMatch(d1.textContent, /plafond habituel|Vos réglages ne changent pas/, 'peu de texte');
  assert.equal(seg('Moyenne ± %').getAttribute('aria-pressed'), 'true');
  const pct = d1.querySelector('input[aria-label^="Pourcentage"]');
  assert.equal(pct.value, '55', 'pourcentage minimal pour atteindre la mise minimale (31 W)');
  assert.equal(okBtn().disabled, false);
  type(pct, 10); // 22 W : sous la mise minimale
  assert.equal(okBtn().disabled, true, 'plafond sous la mise minimale : impossible de valider');
  assert.match(d1.textContent, /Sous la mise minimale \(31 W\)/);
  type(pct, 80);
  assert.match(d1.textContent, /Plafond : 36 W · \+80 % de la moyenne/);
  okBtn().click();
  assert.equal(await p1, 'watch');
  assert.equal(env.mem.autoBids.w5.capMode, 'avg'); assert.equal(env.mem.autoBids.w5.capPct, 80); assert.equal(env.mem.autoBids.w5.watch, true);
  assert.equal(WMX.settings.autoCapMode, 'avg'); assert.equal(WMX.settings.autoCapPct, -10, 'réglages généraux inchangés');
  assert.deepEqual({ mode: env.mem.watchCapPrefs.mode, pct: env.mem.watchCapPrefs.pct }, { mode: 'avg', pct: 80 }, 'choix mémorisé');
  assert.ok(!w.document.querySelector('.wmx-wc'), 'fenêtre fermée');

  // 2) Valeur fixe : le dernier choix (+80 % = 36 W, sous la mise minimale 41 W) est ajusté, on bascule en valeur fixe et on saisit 45 W.
  const p2 = WMX.auctions.toggleWatch('w6', 'Carte w6');
  const d2 = await dlg();
  assert.ok(Number(d2.querySelector('input[aria-label^="Pourcentage"]').value) >= 105, 'proposition ajustée pour atteindre 41 W (moyenne 20 W)');
  seg('Valeur fixe').click();
  const abs = d2.querySelector('input[aria-label^="Valeur maximale"]');
  type(abs, 45);
  assert.match(d2.textContent, /Plafond : 45 W/);
  okBtn().click();
  assert.equal(await p2, 'watch');
  assert.equal(env.mem.autoBids.w6.capMode, 'abs'); assert.equal(env.mem.autoBids.w6.cap, 45);
  assert.equal(env.mem.watchCapPrefs.mode, 'abs'); assert.equal(env.mem.watchCapPrefs.abs, 45);
  env.close();
});

test('veille : « Annuler » dans la fenêtre du plafond ne surveille rien', async () => {
  const a = auction('w7', { seller_id: 'other', current_bid: 30, current_bidder_id: 'rival', end_at: inMin(60) });
  const { env, w, WMX } = await watchEnv({ auctions: [a] });
  WMX.settings.autoCapMode = 'abs'; WMX.settings.autoCapW = 10;
  const p = WMX.auctions.toggleWatch('w7', 'Carte w7');
  for (let i = 0; i < 60 && !w.document.querySelector('.wmx-wc'); i++) await sleep(100);
  [...w.document.querySelectorAll('.wmx-wc .wmx-dlg-row button')].find((x) => x.textContent === 'Annuler').click();
  assert.equal(await p, 'none');
  assert.equal(env.mem.autoBids.w7, undefined, 'aucune règle créée');
  assert.ok(!w.document.querySelector('.wmx-wc'));
  env.close();
});

test('bouton « Marché » : panneau des enchères en cours de la carte (titre exact), « Voir sur le Marché » recopie le titre dans la recherche du jeu, bouton ajouté une fois à la fiche', async () => {
  const mk = (id, title, over = {}) => ({ id, status: 'active', card_id: `c-${id}`, snapshot_rarity: 'R', base_amount: 10, current_bid: null, seller_id: 'seller', end_at: inMin(30), card: { wikipedia_title: title, rarity: 'R' }, ...over });
  const asked = [];
  const env = createEnv({ fetchImpl: async (u) => {
    if (/\/api\/marketplace\?/.test(String(u))) { asked.push(String(u)); return json({ auctions: [mk('m3', 'Beretta', { current_bid: 12 }), mk('m2', 'Beretta 70'), mk('m1', 'Beretta')], hasMore: false }); }
    if (/price-history/.test(String(u))) return json({ by_rarity: { R: { weekly: [{ start: new Date().toISOString().slice(0, 10), avg: 11, count: 3 }] } } });
    return json({});
  } });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/marketplace');
  w.document.body.innerHTML = '<main><input type="search" placeholder="Rechercher une carte…"><button disabled>Rechercher</button></main>';
  const input = w.document.querySelector('input'); const searchBtn = w.document.querySelector('main button');
  input.addEventListener('input', () => { searchBtn.disabled = !input.value; });
  let searched = '';
  searchBtn.addEventListener('click', () => { searched = input.value; });
  for (const f of WMX.features) if (f.name === 'market-search') await f.init?.();
  // Panneau
  WMX.marketSearch.open({ title: 'Beretta', rarity: 'R' });
  for (let i = 0; i < 60 && w.document.querySelectorAll('.wmx-mks-item').length < 2; i++) await sleep(100);
  assert.equal(w.document.querySelectorAll('.wmx-mks-item').length, 2, 'seulement les enchères de « Beretta » (pas « Beretta 70 »)');
  assert.match(asked[0], /q=Beretta/, 'même recherche que la barre du jeu');
  assert.match(w.document.querySelector('.wmx-mks').textContent, /2 enchères en cours/);
  assert.match(w.document.querySelector('.wmx-mks').textContent, /Départ 10 W/);
  assert.match(w.document.querySelector('.wmx-mks').textContent, /Mise 12 W/);
  const items = () => [...w.document.querySelectorAll('.wmx-mks-item')];
  assert.match(items()[0].textContent, /Départ 10 W/, 'les moins chères d’abord (ordre croissant)');
  assert.match(items()[1].textContent, /Mise 12 W/);
  for (let i = 0; i < 80 && !w.document.querySelector('.wmx-mks-pill'); i++) await sleep(100);
  assert.ok(items()[0].querySelector('.wmx-mks-pill.down'), 'moins chère que la moyenne : vert');
  assert.equal(items()[0].querySelector('.wmx-mks-pill').textContent, '−9 %');
  assert.ok(items()[1].querySelector('.wmx-mks-pill.up'), 'plus chère que la moyenne : rouge');
  assert.equal(items()[1].querySelector('.wmx-mks-pill').textContent, '+9 %');
  assert.match(w.document.querySelector('.wmx-mks-count').textContent, /moyenne 11 W/);
  // Recherche pré-remplie
  [...w.document.querySelectorAll('.wmx-mks .wmx-dlg-row button')].find((b) => b.textContent === 'Voir sur le Marché').click();
  for (let i = 0; i < 60 && !searched; i++) await sleep(100);
  assert.equal(input.value, 'Beretta', 'titre recopié dans la barre de recherche du Marché');
  assert.equal(searched, 'Beretta', 'recherche lancée');
  assert.ok(!w.document.querySelector('.wmx-mks'), 'panneau fermé');
  // Fiche d'une carte (autre page) : bouton ajouté une seule fois
  w.history.pushState({}, '', '/collection');
  w.document.body.innerHTML = '<div class="fixed inset-0"><div><h2>Beretta</h2><div><button>Détails</button><button>Marché</button><button>Cadre</button></div><div><div>R</div></div></div></div>';
  const root = w.document.querySelector('.fixed');
  assert.equal(WMX.marketSearch.decorateSheet(root), true);
  assert.equal(WMX.marketSearch.decorateSheet(root), false, 'une seule fois');
  assert.equal(root.querySelectorAll('.wmx-mks-btn').length, 1);
  assert.match(root.querySelector('.wmx-mks-btn').textContent, /Marché/);
  assert.equal(WMX.marketSearch.sheetCard(root).title, 'Beretta');
  env.close();
});

test('veille : bouton « Surveiller » sur le marché (à côté de « Miser »), puis dans la bulle « Mes enchères » sous un petit titre', async () => {
  const a = auction('m1', { seller_id: 'other', base_amount: 50, end_at: inMin(90) });
  const { env, w, WMX } = await watchEnv({ auctions: [a], route: '/marketplace', body: '<a class="card-frame block" href="/marketplace/m1"><div>m1</div></a>' });
  for (let i = 0; i < 60 && !w.document.querySelector('.wmx-mk-acts'); i++) await sleep(150);
  const acts = w.document.querySelector('.wmx-mk-acts');
  assert.ok(acts && acts.querySelector('.wmx-mk-bid') && acts.querySelector('.wmx-mk-watch'), '« Miser » et « Surveiller » côte à côte');
  assert.match(acts.querySelector('.wmx-mk-watch').textContent, /Surveiller/);
  acts.querySelector('.wmx-mk-watch').click();
  for (let i = 0; i < 40 && WMX.auctions.watchState('m1') !== 'watch'; i++) await sleep(100);
  assert.equal(WMX.auctions.watchState('m1'), 'watch');
  assert.equal(env.mem.autoBids.m1.watch, true, 'la règle de veille est mémorisée');
  assert.equal(env.mem.autoBids.m1.mode, 'time', 'toujours « sous un délai » (jamais une mise immédiate)');
  assert.ok(env.mem.autoBids.m1.capMode, 'et toujours avec un plafond');
  await sleep(300);
  assert.match(acts.querySelector('.wmx-mk-watch').textContent, /Surveillée/);
  assert.match(w.document.body.textContent, /est surveillée/, 'notification claire');
  WMX.auctions.openBubble?.();
  w.document.querySelector('.wmx-pill, .wmx-dial')?.click();
  await sleep(300);
  const text = w.document.querySelector('.wmx-bubble')?.textContent || '';
  assert.match(text, /Sous surveillance/, 'la carte surveillée apparaît dans « Mes enchères », sous un petit titre');
  acts.querySelector('.wmx-mk-watch').click(); // second clic : on arrête
  for (let i = 0; i < 40 && WMX.auctions.watchState('m1') !== 'none'; i++) await sleep(100);
  assert.equal(WMX.auctions.watchState('m1'), 'none');
  assert.equal(env.mem.autoBids.m1, undefined);
  env.close();
});

test('veille : bouton « Surveiller » sur la page d\'une enchère, juste au-dessus de la ligne « Miser » du jeu', async () => {
  const id = '3f9c2a10-5b7e-4c11-9d2a-0a1b2c3d4e5f';
  const a = auction(id, { seller_id: 'other', base_amount: 100, end_at: inMin(45) });
  const body = '<main><h1>Carte X</h1><div class="card-frame"><div>Votre solde</div><div class="flex gap-2"><div><input aria-label="Montant de la mise" type="number" min="100"></div><button>Miser</button></div></div></main>';
  const { env, w, WMX } = await watchEnv({ auctions: [a], route: `/marketplace/${id}`, body });
  for (let i = 0; i < 60 && !w.document.querySelector('.wmx-dw'); i++) await sleep(150);
  const box = w.document.querySelector('.wmx-dw');
  assert.ok(box, 'bouton ajouté');
  assert.equal(box.nextElementSibling.querySelector('button').textContent, 'Miser', 'juste au-dessus de la ligne « Miser »');
  assert.match(box.querySelector('.wmx-dw-btn').textContent, /Surveiller \(mise au dernier moment\)/);
  box.querySelector('.wmx-dw-btn').click();
  for (let i = 0; i < 40 && WMX.auctions.watchState(id) !== 'watch'; i++) await sleep(100);
  await sleep(300);
  assert.match(w.document.querySelector('.wmx-dw-btn').textContent, /Surveillée · sous \d+ s/);
  env.close();
});

test('marché : badge de moyenne et verdict sous chaque enchère visible', async () => {
  const mk = (id, cardId, price) => ({ id, card_id: cardId, snapshot_rarity: 'UR', base_amount: price, current_bid: null, card: { wikipedia_title: id, rarity: 'UR' } });
  const list = [mk('m1', 'k1', 70), mk('m2', 'k2', 100), mk('m3', 'k3', 300), mk('m4', 'k4', 50)];
  const env = createEnv({ fetchImpl: async (u) => {
    const s = String(u);
    if (/\/(sales|price-history)/.test(s)) {
      const id = s.match(/cards\/([^/]+)\//)[1];
      return id === 'k4' ? json({ summary: {} }) : json({ summary: { UR: { average: 100, count: 12, latest: 95 } } });
    }
    return json({ auctions: list });
  } });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/marketplace');
  w.document.body.innerHTML = list.map((a) => `<a class="card-frame block" href="/marketplace/${a.id}"><div>${a.id}</div></a>`).join('');
  for (const f of WMX.features) if (f.name === 'market') f.init();
  for (let i = 0; i < 80 && w.document.querySelectorAll('.wmx-mk:not(.wait)').length < 4; i++) await sleep(150);
  const txt = (id) => w.document.querySelector(`a[href$="/${id}"] .wmx-mk`);
  assert.match(txt('m1').textContent, /Moy\. 100 W.*-30 %.*Bonne affaire/);
  assert.match(txt('m2').textContent, /Prix correct/);
  assert.match(txt('m3').textContent, /\+200 %.*Trop cher/);
  assert.match(txt('m4').textContent, /Sans vente.*Prix inconnu/);
  assert.ok(txt('m1').classList.contains('deal') && txt('m3').classList.contains('high'));
  env.close();
});

test('marché : « Miser le minimum » pose le minimum de la page d\'enchère, sans navigation', async () => {
  const list = [{ id: 'q1', card_id: 'k1', snapshot_rarity: 'R', base_amount: 10, current_bid: null, card: { wikipedia_title: 'Carte Q1', rarity: 'R' } }];
  const env = createEnv({ fetchImpl: async (u) => (/\/(sales|price-history)/.test(String(u)) ? json({ summary: { R: { average: 12, count: 5, latest: 11 } } }) : json({ auctions: list, selling: [], bidding: [], won: [{ winner_id: ME }], history: [] })) });
  const { w, WMX } = env;
  const clicks = fakeBidPages(w, 11);
  w.history.pushState({}, '', '/marketplace');
  w.document.body.innerHTML = '<a class="card-frame" href="/marketplace/q1"><div>Carte Q1</div></a>';
  for (const f of WMX.features) if (f.name === 'market' || f.name === 'auctions') await f.init();
  for (let i = 0; i < 60 && !w.document.querySelector('.wmx-mk-bid'); i++) await sleep(150);
  const btn = w.document.querySelector('.wmx-mk-bid');
  assert.ok(btn, 'bouton présent');
  assert.equal(btn.textContent, 'Miser');
  btn.click();
  for (let i = 0; i < 40 && !clicks.length; i++) await sleep(150);
  assert.deepEqual(clicks, ['11']);
  assert.equal(w.location.pathname, '/marketplace', 'aucune navigation');
  env.close();
});

test('échanges : la réponse allégée du jeu (/api/trades?active=1, sans titres) n’efface plus les cartes d’une offre ; « Annuler l’offre » encadré de rouge', async () => {
  const env = createEnv({ fetchImpl: async () => json({ summary: { PC: { average: 26, count: 9, latest: 1 } } }) });
  const { w, mem, WMX } = env;
  mem.myUserId = 'u1';
  w.history.pushState({}, '', '/trades');
  w.document.body.innerHTML = `<main><div class="card-frame">À bob · En attente<span title="Gl">Gl</span><button>Annuler l'offre</button>
    <button aria-label="Voir le détail de l'échange">+</button></div></main>`;
  for (const f of WMX.features) if (f.name === 'trades') await f.init();
  const send = (items) => w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/trades', method: 'GET', status: 200, data: { trades: [{
    id: 't1', initiator_id: 'u1', recipient_id: 'u2', initiator_wikibidous: 15, recipient_wikibidous: 0, initiator: { username: 'moi' }, recipient: { username: 'bob' }, items }] } } }));
  send([{ offered_by: 'u2', card_id: 'g1', snapshot_rarity: 'PC', card: { wikipedia_title: 'Gl' } }]);
  const sum = () => w.document.querySelector('.wmx-tv-sum')?.textContent || '';
  for (let i = 0; i < 60 && !/Vous recevez\s*26 W/.test(sum()); i++) await sleep(100);
  assert.match(sum(), /Vous recevez\s*26 W/);
  send([{ offered_by: 'u2', card_id: 'g1' }]); // réponse allégée : identifiants seulement
  await sleep(500);
  assert.match(sum(), /Vous recevez\s*26 W/, 'la carte reçue reste comptée');
  assert.ok(w.document.querySelector('button.wmx-tc-cancel'), '« Annuler l’offre » repéré et encadré');
  env.close();
});

test('échanges : fenêtre « Échanger avec » — moyenne sur chaque carte, cartes cochées suivies des deux côtés, bilan avant l’envoi', async () => {
  const avg = { a1: 100, b1: 300 };
  const env = createEnv({ fetchImpl: async (u) => {
    const id = String(u).match(/cards\/([^/]+)\//)?.[1];
    return json({ summary: { R: { average: avg[id] || 10, count: 9, latest: 1 } } });
  } });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/trades');
  const card = (title, sel) => `<button class="relative border-2 ${sel ? 'border-[var(--color-accent)]' : 'border-transparent'}"><div class="relative"><div class="absolute top-2 left-2">R</div><h3>${title}</h3></div></button>`;
  const modal = (tab, cards, mine, theirs) => `<div class="w-full max-w-5xl"><div>Échanger avec bob</div><div>Moi : ${mine} carte ⇆ bob : ${theirs} carte</div>
    <button class="${tab === 'mine' ? 'border-b-2' : ''}">Mes cartes</button><button class="${tab === 'theirs' ? 'border-b-2' : ''}">Cartes de bob</button>
    <div>${cards}</div><div><button>Annuler</button><button>Envoyer l'offre</button></div></div>`;
  for (const f of WMX.features) if (f.name === 'trade-composer') await f.init();
  w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/my-collection?owned_by=bob', method: 'GET', status: 200, data: { collection: [
    { card_id: 'a1', snapshot_rarity: 'R', card: { wikipedia_title: 'Alpha' } }, { card_id: 'a2', snapshot_rarity: 'R', card: { wikipedia_title: 'Autre' } }] } } }));
  w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/profile/bob/collection?page=0', method: 'GET', status: 200, data: { collection: [
    { card_id: 'b1', snapshot_rarity: 'R', card: { wikipedia_title: 'Beta' } }] } } }));
  w.document.body.innerHTML = modal('mine', card('Alpha', true) + card('Autre', false), 1, 0);
  const bar = () => w.document.querySelector('.wmx-tc-bar')?.textContent || '';
  for (let i = 0; i < 60 && !/Vous donnez\s*100 W/.test(bar()); i++) await sleep(100);
  assert.match(bar(), /Vous donnez\s*100 W/, 'ma carte cochée est comptée');
  assert.equal(w.document.querySelectorAll('.wmx-tc-price').length, 2, 'une moyenne sur chaque carte');
  w.document.body.innerHTML = modal('theirs', card('Beta', true), 1, 1); // autre onglet : ma carte cochée n'est plus affichée mais reste comptée
  for (let i = 0; i < 60 && !/Vous recevez\s*300 W/.test(bar()); i++) await sleep(100);
  assert.match(bar(), /Vous donnez\s*100 W/);
  assert.match(bar(), /Vous recevez\s*300 W/);
  assert.match(bar(), /Avantageux : vous gagnez 200 W/);
  w.document.body.innerHTML = modal('theirs', card('Beta', false), 0, 0); // tout décoché
  for (let i = 0; i < 30 && !/Cochez des cartes/.test(bar()); i++) await sleep(100);
  assert.match(bar(), /Cochez des cartes/, 'plus rien de coché : invitation à cocher');
  env.close();
});

test('échanges : les wikibidous de l’offre (fenêtre « Contre-offre avec » ou « Échanger avec ») comptent dans le bilan — plus de « perdu à 100 % » quand on demande des wikibidous', async () => {
  const env = createEnv({ fetchImpl: async (u) => {
    const id = String(u).match(/cards\/([^/]+)\//)?.[1];
    return json({ summary: { R: { average: id === 'a1' ? 100 : 10, count: 9, latest: 1 } } });
  } });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/trades');
  const card = (title, sel) => `<button class="relative border-2 ${sel ? 'border-[var(--color-accent)]' : 'border-transparent'}"><div class="relative"><div class="absolute top-2 left-2">R</div><h3>${title}</h3></div></button>`;
  // Même ligne de compteurs que le jeu : deux éléments collés, « · N wb » seulement quand il y a des wikibidous.
  const modal = (head, mine, theirs) => `<div class="w-full max-w-5xl"><div>${head}</div><div><span>${mine}</span><span>${theirs}</span></div>
    <button class="border-b-2">Mes cartes</button><button>Cartes de bob</button><div>${card('Alpha', true)}</div><div><button>Annuler</button><button>Envoyer l'offre</button></div></div>`;
  for (const f of WMX.features) if (f.name === 'trade-composer') await f.init();
  w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/my-collection?owned_by=bob', method: 'GET', status: 200, data: { collection: [
    { card_id: 'a1', snapshot_rarity: 'R', card: { wikipedia_title: 'Alpha' } }] } } }));
  const bar = () => w.document.querySelector('.wmx-tc-bar')?.textContent || '';
  // Je donne une carte de 100 W et je demande 90 wikibidous : quasi équivalent.
  w.document.body.innerHTML = modal('Contre-offre avec bob', 'Moi : 1 carte', 'bob : 0 cartes · 90 wb');
  for (let i = 0; i < 60 && !/Vous recevez\s*90 W/.test(bar()); i++) await sleep(100);
  assert.match(bar(), /Vous donnez\s*100 W/);
  assert.match(bar(), /Vous recevez\s*90 W/, 'les wikibidous demandés sont comptés');
  assert.match(bar(), /Équilibré|équilibré|Désavantageux : vous perdez 10 W/, 'plus de « perdu à 100 % »');
  assert.doesNotMatch(bar(), /-100|\(−100|100 %/);
  assert.match(bar(), /wikibidous comptés/);
  // Mes wikibidous ajoutés (« Moi : 1 carte · 5 wb ») : comptés de mon côté ; espace insécable dans les milliers.
  w.document.body.innerHTML = modal('Échanger avec bob', 'Moi : 1 carte · 5 wb', 'bob : 0 cartes · 1 500 wb');
  for (let i = 0; i < 60 && !/Vous recevez\s*1\s?500 W/.test(bar()); i++) await sleep(100);
  assert.match(bar(), /Vous donnez\s*105 W/, 'ma carte (100 W) + mes 5 wikibidous');
  assert.match(bar(), /Vous recevez\s*1\s500 W/);
  assert.match(bar(), /Avantageux/);
  env.close();
});

test('échanges : bilan visible tout de suite, vu de mon côté (je donne / je reçois, verdict), détail des cartes avec « nouvelle / déjà »', async () => {
  const env = createEnv({ fetchImpl: async (u) => {
    const id = String(u).match(/cards\/([^/]+)\//)?.[1];
    return json({ summary: { UR: { average: id === 'c1' ? 100 : 40, count: 9, latest: 1 }, R: { average: 10, count: 9, latest: 1 } } });
  } });
  const { w, mem, WMX } = env;
  mem.myUserId = 'u2';
  w.history.pushState({}, '', '/trades');
  w.document.body.innerHTML = `<div class="card-frame">De bob · En attente<span title="Alpha">Alpha</span><span title="Beta">Beta</span>
    <button aria-label="Voir le détail de l'échange">+</button></div>`;
  WMX.inventory.find = (t) => (t === 'Alpha' ? { count: 2 } : null);
  for (const f of WMX.features) if (f.name === 'trades') await f.init();
  w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/trades', method: 'GET', status: 200, data: { trades: [{
    id: 't1', initiator_id: 'u1', recipient_id: 'u2', initiator_wikibidous: 5, recipient_wikibidous: 0,
    initiator: { username: 'bob' }, recipient: { username: 'moi' },
    items: [
      { offered_by: 'u1', card_id: 'c1', snapshot_rarity: 'UR', card: { wikipedia_title: 'Alpha' } },
      { offered_by: 'u2', card_id: 'c2', snapshot_rarity: 'UR', card: { wikipedia_title: 'Beta' } },
    ] }] } } }));
  const sum = () => w.document.querySelector('.wmx-tv-sum');
  for (let i = 0; i < 60 && !(sum() && sum().dataset.kind === 'win'); i++) await sleep(150);
  assert.ok(sum(), 'bilan affiché sans clic');
  assert.match(sum().textContent, /Vous donnez\s*40 W/, 'je donne Beta (40 W)');
  assert.match(sum().textContent, /Vous recevez\s*105 W/, 'je reçois Alpha (100 W) + 5 wikibidous');
  assert.match(sum().textContent, /Avantageux : vous gagnez 65 W \(\+163 %\)/);
  assert.ok(w.document.querySelector('.wmx-tv'), 'détail des cartes déplié d’office');
  assert.equal(w.document.querySelector('.wmx-tv-btn').textContent, 'Masquer le détail');
  const d = w.document.querySelector('.wmx-tv').textContent;
  assert.match(d, /Vous donne/);
  assert.match(d, /Vous recevez \(de bob\)/);
  assert.match(d, /Alphadéjà ×2/, 'carte reçue déjà possédée');
  assert.match(d, /Wikibidous\s*5 W/);
  w.document.querySelector('.wmx-tv-btn').click();
  await sleep(50);
  assert.equal(w.document.querySelector('.wmx-tv'), null, 'repliable d’un clic');
  assert.equal(w.document.querySelector('.wmx-tv-btn').textContent, 'Détail des cartes');
  env.close();
});

test('marché : plusieurs « Miser le minimum » de suite se mettent en file et sont misés l\'un après l\'autre', async () => {
  const mk = (id, cid) => ({ id, card_id: cid, snapshot_rarity: 'R', base_amount: 10, current_bid: null, card: { wikipedia_title: `Carte ${id}`, rarity: 'R' } });
  const list = [mk('f1', 'k1'), mk('f2', 'k2'), mk('f3', 'k3')];
  const env = createEnv({ fetchImpl: async (u) => (/\/(sales|price-history)/.test(String(u)) ? json({ summary: { R: { average: 12, count: 5, latest: 11 } } }) : json({ auctions: list, selling: [], bidding: [], won: [{ winner_id: ME }], history: [] })) });
  const { w, WMX } = env;
  const clicks = fakeBidPages(w, 11);
  w.history.pushState({}, '', '/marketplace');
  w.document.body.innerHTML = list.map((a) => `<a class="card-frame" href="/marketplace/${a.id}"><div>${a.id}</div></a>`).join('');
  for (const f of WMX.features) if (f.name === 'market' || f.name === 'auctions') await f.init();
  for (let i = 0; i < 80 && w.document.querySelectorAll('.wmx-mk-bid').length < 3; i++) await sleep(150);
  const btns = [...w.document.querySelectorAll('.wmx-mk-bid')];
  assert.equal(btns.length, 3);
  btns.forEach((b) => b.click()); // trois clics d'affilée, sans attendre
  assert.match(btns[1].textContent, /En file/);
  assert.match(btns[2].textContent, /En file/);
  for (let i = 0; i < 160 && clicks.length < 3; i++) await sleep(150);
  assert.deepEqual(clicks, ['11', '11', '11']);
  env.close();
});

test('marché : mes ventes n\'ont pas de bouton de mise et affichent bénéfice / perte', async () => {
  const mine = (id, cid, price) => ({ id, card_id: cid, seller_id: 'me-1', status: 'active', snapshot_rarity: 'UR', base_amount: price, current_bid: null, end_at: inMin(30), card: { wikipedia_title: id, rarity: 'UR' } });
  const sell = [mine('v1', 'k1', 130), mine('v2', 'k2', 60)];
  const buy = { id: 'b1', card_id: 'k3', seller_id: 'other', status: 'active', snapshot_rarity: 'UR', base_amount: 50, current_bid: null, end_at: inMin(30), card: { wikipedia_title: 'b1', rarity: 'UR' } };
  const env = createEnv({ fetchImpl: async (u) => (/\/(sales|price-history)/.test(String(u)) ? json({ summary: { UR: { average: 100, count: 9, latest: 90 } } }) : json({ auctions: [buy, ...sell], selling: sell, bidding: [], won: [{ winner_id: 'me-1' }], history: [] })) });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/marketplace');
  w.document.body.innerHTML = ['v1', 'v2', 'b1'].map((id) => `<a class="card-frame" href="/marketplace/${id}"><div>${id}</div></a>`).join('');
  for (const f of WMX.features) if (f.name === 'market' || f.name === 'auctions') await f.init();
  for (let i = 0; i < 80 && w.document.querySelectorAll('.wmx-mk:not(.wait)').length < 3; i++) await sleep(150);
  const q = (id) => w.document.querySelector(`a[href$="/${id}"]`);
  assert.match(q('v1').querySelector('.wmx-mk').textContent, /\+30 %.*Bénéfice/);
  assert.match(q('v2').querySelector('.wmx-mk').textContent, /-40 %.*À perte/);
  assert.equal(q('v1').querySelector('.wmx-mk-bid'), null, 'pas de bouton de mise sur ma vente');
  assert.equal(q('v2').querySelector('.wmx-mk-bid'), null);
  assert.ok(q('b1').querySelector('.wmx-mk-bid'), 'bouton présent sur une enchère des autres');
  assert.match(q('b1').querySelector('.wmx-mk').textContent, /Bonne affaire/);
  env.close();
});

test('mise automatique : jamais de surenchère sur soi-même (état réel de l\'enchère contrôlé avant de miser)', async () => {
  // La liste (en retard) dit qu'un rival mène, mais l'état réel de l'enchère dit que c'est moi.
  const stale = auction('z1', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: inMin(60) });
  const payload = { selling: [], bidding: [stale], won: [{ winner_id: ME }], history: [] };
  const env = createEnv({ fetchImpl: async (u) => (/\/api\/marketplace\/z1/.test(String(u)) ? json({ auction: { current_bidder_id: ME, current_bid: 9, status: 'active' } }) : json(payload)) });
  const { w, WMX } = env;
  const clicks = fakeBidPages(w, 10);
  env.mem.autoBids = { z1: { mode: 'outbid' } };
  for (const f of WMX.features) await f.init?.();
  await sleep(6500);
  assert.deepEqual(clicks, [], 'aucune mise : le contrôle en direct montre que je mène déjà');
  env.close();
});

test('réglages : raretés à vendre de l’assistant (toutes par défaut, liste ordonnée modifiable, enregistrée)', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  WMX.openSettings('Assistant de vente');
  const wrap = w.document.querySelector('.wmx-rord');
  assert.ok(wrap, 'le podium est dans les réglages');
  assert.equal(wrap.querySelectorAll('.wmx-rord-list li').length, 0, 'aucune priorité au départ');
  const pressed = () => [...w.document.querySelectorAll('.wmx-rord .wmx-seg-btn')].find((b) => b.getAttribute('aria-pressed') === 'true').textContent;
  assert.equal(pressed(), 'Toutes les raretés');
  [...w.document.querySelectorAll('.wmx-rord .wmx-seg-btn')].find((b) => b.textContent === 'Seulement celles-ci').click();
  const rows = () => [...w.document.querySelectorAll('.wmx-rord-list li')].map((li) => li.querySelector('.wmx-rord-r').textContent);
  assert.deepEqual(rows(), ['L'], 'une liste proposée : les légendaires d’abord');
  const add = (r) => [...w.document.querySelectorAll('.wmx-rord-add .wmx-rord-btn')].find((b) => b.textContent === r).click();
  add('UR'); add('SR');
  assert.deepEqual(rows(), ['L', 'UR', 'SR']);
  w.document.querySelectorAll('.wmx-rord-list li')[1].querySelector('button[title="Monter"]').click();
  assert.deepEqual(rows(), ['UR', 'L', 'SR'], 'les ultra rares passent devant');
  w.document.querySelectorAll('.wmx-rord-list li')[1].querySelector('button[title="Monter"]').click();
  assert.deepEqual(rows(), ['L', 'UR', 'SR'], 'les légendaires repassent devant');
  add('R');
  assert.deepEqual(rows(), ['L', 'UR', 'SR', 'R'], 'une rareté ajoutée à la liste');
  w.document.querySelectorAll('.wmx-rord-list li')[3].querySelector('button[title="Retirer de la liste"]').click();
  assert.deepEqual(rows(), ['L', 'UR', 'SR']);
  [...w.document.querySelectorAll('.wmx-modal footer .wmx-btn')].find((b) => b.textContent === 'Appliquer').click();
  await sleep(300);
  assert.equal(WMX.settings.autoSellPriorityRar, 'L,UR,SR', 'l’ordre est enregistré');
  WMX.openSettings('Assistant de vente');
  [...w.document.querySelectorAll('.wmx-rord .wmx-seg-btn')].find((b) => b.textContent === 'Toutes les raretés').click();
  assert.equal(w.document.querySelectorAll('.wmx-rord-list li').length, 0, 'retour à aucune priorité');
  [...w.document.querySelectorAll('.wmx-modal footer .wmx-btn')].find((b) => b.textContent === 'Appliquer').click();
  await sleep(300);
  assert.equal(WMX.settings.autoSellPriorityRar, '', 'plus aucune priorité');
  env.close();
});

test('inventaire : relecture légère des cartes étiquetées (filtre tag_id) : cartes nouvellement étiquetées vues, étiquette retirée prise en compte', async () => {
  const tagV = { id: 'T1', name: 'VENTE' };
  const row = (id, title, rarity, tags) => ({ id, card_id: 'c-' + id, count: 1, starred: false, tags, card: { wikipedia_title: title, rarity, id: 'c-' + id } });
  const calls = [];
  const env = createEnv({ fetchImpl: async (u) => {
    const s = String(u);
    if (!s.includes('/api/my-collection')) return json({});
    const p = new URL(s).searchParams;
    calls.push(p.get('tag_id') || 'tout');
    if (p.get('tag_id') === 'T1') return json({ collection: p.get('page') === '0' ? [row('a', 'Alpha', 'SR', [tagV]), row('c', 'Gamma', 'legendaire', [tagV])] : [] });
    return json({ collection: [] });
  } });
  const { WMX } = env;
  env.mem.invCacheV2 = { t: Date.now(), complete: true, items: [
    { id: 'a', card_id: 'c-a', title: 'Alpha', rarity: 'SR', count: 1, starred: false, tags: [tagV] },
    { id: 'b', card_id: 'c-b', title: 'Beta', rarity: 'R', count: 1, starred: false, tags: [tagV] }, // n'a plus l'étiquette dans le jeu
    { id: 'c', card_id: 'c-c', title: 'Gamma', rarity: 'L', count: 1, starred: false, tags: [] },     // vient d'être étiquetée dans le jeu
  ] };
  await WMX.inventory.ensure();
  assert.equal(await WMX.inventory.refreshTagged(['inconnue']), false, 'étiquette inconnue : on laisse le chargement complet faire');
  assert.equal(calls.length, 0, 'aucune requête dans ce cas');
  assert.equal(await WMX.inventory.refreshTagged(['vente']), true);
  assert.ok(calls.every((c) => c === 'T1'), 'seules les cartes de l’étiquette sont relues, pas toute la collection');
  const by = Object.fromEntries(WMX.inventory.items().map((it) => [it.title, it.tags.map((x) => x.name)]));
  assert.deepEqual(by.Gamma, ['VENTE'], 'la Légendaire nouvellement étiquetée est vue');
  assert.deepEqual(by.Alpha, ['VENTE']);
  assert.deepEqual(by.Beta, [], 'l’étiquette retirée dans le jeu est retirée aussi ici');
  env.close();
});

test('inventaire : grande étiquette (2 250 cartes, 45 pages) relue en entier ; lecture interrompue : copie inchangée (avant : au-delà de 2 000 cartes, les dernières perdaient l’étiquette)', async () => {
  const tagV = { id: 'T1', name: 'Animaux' };
  const N = 2250;
  const name = (i) => `Carte ${String(i).padStart(4, '0')}`;
  const row = (i) => ({ id: `r${i}`, card_id: `c${i}`, count: 1, starred: false, tags: [tagV], card: { wikipedia_title: name(i), rarity: 'commune', id: `c${i}` } });
  const state = { failAt: -1, reads: 0 };
  const env = createEnv({ fetchImpl: async (u) => {
    const p = new URL(String(u)).searchParams;
    if (p.get('tag_id') !== 'T1') return json({ collection: [] });
    const page = Number(p.get('page'));
    state.reads += 1;
    if (page === state.failAt) return json({ code: 'automation_limit' }, 403);
    return json({ collection: Array.from({ length: 50 }, (_, k) => page * 50 + k).filter((i) => i < N).map(row) });
  } });
  const { w, WMX } = env;
  const fast = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms, ...a) => fast(fn, Math.min(ms || 0, 1), ...a); // pauses entre les pages raccourcies
  env.mem.invCacheV2 = { t: Date.now(), complete: true, items: Array.from({ length: N }, (_, i) => ({ id: `r${i}`, card_id: `c${i}`, title: name(i), rarity: 'C', count: 1, starred: false, tags: [tagV] })) };
  await WMX.inventory.ensure();
  const untagged = () => [...WMX.inventory.items().filter((it) => !it.tags.length).map((it) => it.title)]; // tableau recréé ici (autre « monde » JavaScript)
  assert.equal(await WMX.inventory.refreshTagged(['animaux']), true);
  assert.equal(state.reads, 46, '45 pages pleines puis une page vide');
  assert.deepEqual(untagged(), [], 'aucune carte ne perd l’étiquette (avant : les 250 dernières)');
  state.failAt = 30; state.reads = 0; // le jeu refuse une page en cours de route
  WMX.inventory.patch(['r2200'], (it) => { it.tags = []; }); // marqueur : la copie ne doit pas bouger
  assert.equal(await WMX.inventory.refreshTagged(['animaux']), false, 'lecture incomplète');
  assert.deepEqual(untagged(), ['Carte 2200'], 'copie laissée telle quelle : aucune étiquette retirée sur une lecture partielle');
  env.close();
});

test('inventaire : contrôle du nombre de cartes par étiquette (1 requête) ; relecture seulement si ce nombre change', async () => {
  const tagV = { id: 'T1', name: 'VENTE' };
  const state = { count: 2, reads: 0, checks: 0 };
  const env = createEnv({ fetchImpl: async (u) => {
    const s = String(u);
    if (!s.includes('/api/my-collection')) return json({});
    const p = new URL(s).searchParams;
    if (p.get('stats') === '1') { state.checks += 1; return json({ collection: [], tagOptions: [{ id: 'T1', name: 'VENTE', cardCount: state.count }] }); }
    if (p.get('tag_id') === 'T1') { // le jeu rend les cartes qui portent l'étiquette (autant que son compteur)
      if (p.get('page') === '0') state.reads += 1;
      return json({ collection: p.get('page') === '0' ? Array.from({ length: state.count }, (_, i) => ({ id: i ? 'r' + i : 'a', card_id: 'c-' + i, count: 1, starred: false, tags: [tagV], card: { wikipedia_title: 'Carte ' + i, rarity: 'SR' } })) : [] });
    }
    return json({ collection: [] });
  } });
  const { WMX } = env;
  env.mem.invCacheV2 = { t: Date.now(), complete: true, items: [{ id: 'a', card_id: 'c-a', title: 'Alpha', rarity: 'SR', count: 1, starred: false, tags: [tagV] }] };
  await WMX.inventory.ensure();
  assert.equal(await WMX.inventory.syncTagged(['VENTE']), true, 'première vérification : on relit une fois pour s’aligner');
  assert.deepEqual([state.checks, state.reads], [1, 1]);
  assert.equal(await WMX.inventory.syncTagged(['VENTE']), false, 'même nombre de cartes : rien n’est relu');
  assert.deepEqual([state.checks, state.reads], [2, 1], 'une seule requête de contrôle, aucune relecture');
  state.count = 3; // une carte de plus portent l'étiquette
  assert.equal(await WMX.inventory.syncTagged(['VENTE']), true, 'nombre différent : on relit les cartes de l’étiquette');
  assert.deepEqual([state.checks, state.reads], [3, 2]);
  assert.equal(await WMX.inventory.syncTagged(['VENTE'], { force: true }), true, 'relecture forcée (bouton Lancer maintenant)');
  env.close();
});

test('inventaire : une carte partie en vente puis revenue invendue revient dans l’inventaire (elle n’est plus oubliée à vie)', async () => {
  const tagV = { id: 'T1', name: 'VENTE' };
  const row = (id, title, rarity, tags) => ({ id, card_id: 'c-' + id, count: 1, starred: false, tags, card: { wikipedia_title: title, rarity, id: 'c-' + id } });
  const state = { back: false };
  const env = createEnv({ fetchImpl: async (u) => {
    const s = String(u);
    if (!s.includes('/api/my-collection')) return json({});
    const p = new URL(s).searchParams;
    if (p.get('stats') === '1') return json({ collection: [], tagOptions: [{ id: 'T1', name: 'VENTE', cardCount: state.back ? 2 : 1 }] });
    if (p.get('tag_id') === 'T1') return json({ collection: p.get('page') === '0' ? [row('b', 'Beta', 'SR', [tagV]), ...(state.back ? [row('a', 'Alpha légendaire', 'legendaire', [tagV])] : [])] : [] });
    return json({ collection: [] });
  } });
  const { w, WMX } = env;
  env.mem.invCacheV2 = { t: Date.now() - 60000, complete: true, items: [
    { id: 'a', card_id: 'c-a', title: 'Alpha légendaire', rarity: 'L', count: 1, starred: false, tags: [tagV] },
    { id: 'b', card_id: 'c-b', title: 'Beta', rarity: 'SR', count: 1, starred: false, tags: [tagV] },
  ] };
  await WMX.inventory.ensure();
  const titles = () => [...WMX.inventory.items().map((it) => it.title)].sort(); // tableau recréé ici (celui du jeu simulé vient d'un autre « monde » JavaScript)
  w.dispatchEvent(new w.CustomEvent('wmx:discard', { detail: { card_id: 'c-a' } })); // Alpha part en vente : retirée de l'inventaire
  assert.deepEqual(titles(), ['Beta']);
  await sleep(30);
  state.back = true; // l'enchère se termine sans acheteur : Alpha est revenue dans la collection
  await WMX.inventory.syncTagged(['VENTE'], { force: true });
  assert.deepEqual(titles(), ['Alpha légendaire', 'Beta'], 'la carte revenue est de nouveau vue (avant : retirée à vie)');
  env.close();
});

test('assistant de vente : filet de sécurité — une carte mise en vente par l’assistant, revenue invendue sans étiquette et oubliée par la mémoire, est rattrapée', async () => {
  const now = Date.now();
  const end = (ms) => new Date(Date.now() - ms).toISOString();
  const market = { selling: [], history: [
    { card_id: 'o1', status: 'settled_unsold', owned: true, end_at: end(20 * 60000), snapshot_rarity: 'L', card: { wikipedia_title: 'Otto Abetz' } },
    { card_id: 'o2', status: 'settled_unsold', owned: true, end_at: end(20 * 60000), snapshot_rarity: 'L', card: { wikipedia_title: 'Déjà étiquetée' } },
    { card_id: 'o3', status: 'settled_unsold', owned: true, end_at: end(20 * 60000), snapshot_rarity: 'L', card: { wikipedia_title: 'Vendue à la main' } },
    { card_id: 'o4', status: 'settled_unsold', owned: false, end_at: end(20 * 60000), snapshot_rarity: 'L', card: { wikipedia_title: 'Pas revenue' } },
    { card_id: 'o5', status: 'settled_sold', owned: false, end_at: end(60000), snapshot_rarity: 'L', card: { wikipedia_title: 'Revendue ensuite' } },
    { card_id: 'o5', status: 'settled_unsold', owned: true, end_at: end(20 * 60000), snapshot_rarity: 'L', card: { wikipedia_title: 'Revendue ensuite' } },
  ] };
  const env = createEnv({ fetchImpl: async () => json({ selling: market.selling, bidding: [], won: [], history: market.history }) });
  const { WMX } = env;
  env.mem.invCacheV2 = { t: now, complete: true, items: [
    { id: 'i1', card_id: 'o1', title: 'Otto Abetz', rarity: 'L', count: 1, starred: false, tags: [] },
    { id: 'i2', card_id: 'o2', title: 'Déjà étiquetée', rarity: 'L', count: 1, starred: false, tags: [{ name: 'VENTE' }] },
    { id: 'i3', card_id: 'o3', title: 'Vendue à la main', rarity: 'L', count: 1, starred: false, tags: [] },
  ] };
  await WMX.inventory.ensure();
  Object.assign(WMX.settings, { autoSell: true, autoSellTags: 'VENTE' });
  const S = WMX.autoSell.state();
  S.leader = true;
  for (const id of ['o1', 'o2', 'o4', 'o5']) S.log[id] = [now - 30 * 60000]; // mises en vente par l'assistant il y a 30 min (pas o3)
  const calls = [];
  const log = [];
  WMX.quick.bulk = (type, items, extra) => calls.push([type, items[0].card_id, extra.tag]);
  WMX.journal.add = (cat, text, level) => log.push([level || 'info', text]);
  const R = WMX.autoSell.retag;
  assert.deepEqual(Object.keys(R.memory()), [], 'la mémoire des étiquettes ne connaît aucune de ces cartes');
  await R.pass();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [['tag', 'o1', 'VENTE']], 'seule la carte de l’assistant, revenue, sans étiquette et pas revendue ensuite est rattrapée');
  assert.ok(log.some(([lv, t]) => lv === 'warn' && /Otto Abetz.*rattrapage/.test(t)), 'le rattrapage est noté au journal');
  calls.length = 0;
  await R.pass();
  assert.deepEqual(calls, [], 'pas de nouvelle requête avant 2 min (et la demande en cours n’est pas doublée)');
  env.close();
});

test('assistant de vente : une carte invendue retrouve l’étiquette de vente 30 s après la fin ; pas revenue : 5 essais espacés de 30 s puis erreur au journal ; vendue ou remise en vente : on n’y touche pas', async () => {
  const now = Date.now();
  const market = { history: [], selling: [] };
  const env = createEnv({ fetchImpl: async () => json({ selling: market.selling, bidding: [], won: [], history: market.history }) });
  const { WMX } = env;
  env.mem.invCacheV2 = { t: now, complete: true, items: [
    { id: 'i1', card_id: 'c1', title: 'Invendue', rarity: 'R', count: 1, starred: false, tags: [{ name: 'VENTE' }, { name: 'Animaux' }] },
    { id: 'i2', card_id: 'c2', title: 'Vendue', rarity: 'C', count: 1, starred: false, tags: [{ name: 'VENTE' }] },
    { id: 'i3', card_id: 'c3', title: 'Sans étiquette de vente', rarity: 'C', count: 1, starred: false, tags: [{ name: 'Animaux' }] },
    { id: 'i4', card_id: 'c4', title: 'Pas revenue', rarity: 'C', count: 1, starred: false, tags: [{ name: 'VENTE' }] },
    { id: 'i5', card_id: 'c5', title: 'Remise en vente', rarity: 'C', count: 1, starred: false, tags: [{ name: 'VENTE' }] },
  ] };
  await WMX.inventory.ensure();
  WMX.settings.autoSellTags = 'VENTE';
  const calls = [];
  const log = [];
  WMX.quick.bulk = (type, items, extra) => calls.push({ type, id: items[0].card_id, extra });
  WMX.journal.add = (cat, text, level) => log.push([level || 'info', text]);
  const R = WMX.autoSell.retag;
  for (const id of ['c1', 'c2', 'c3', 'c4', 'c5']) R.remember(id);
  assert.deepEqual(Object.keys(R.memory()).sort(), ['c1', 'c2', 'c4', 'c5'], 'seules les cartes portant l’étiquette de vente sont mémorisées');
  assert.deepEqual(Array.from(R.memory().c1.tags), ['VENTE'], 'uniquement l’étiquette de vente, pas les autres');
  for (const m of Object.values(R.memory())) m.at = now - 3600000; // mises en vente il y a 1 h
  const end = (ms) => new Date(Date.now() - ms).toISOString();
  const due = () => { for (const m of Object.values(R.memory())) m.nextAt = 0; }; // on avance le temps : tous les essais sont dus
  market.history = [
    { card_id: 'c1', status: 'settled_unsold', owned: true, end_at: end(10000) },
    { card_id: 'c2', status: 'settled_sold', owned: false, end_at: end(10000) },
    { card_id: 'c4', status: 'settled_unsold', owned: false, end_at: end(10000) },
    { card_id: 'c5', status: 'settled_unsold', owned: true, end_at: end(10000) },
  ];
  market.selling = [{ card_id: 'c5', status: 'active' }]; // remise en vente entre-temps
  await R.pass();
  assert.equal(calls.length, 0, 'finies il y a 10 s : on attend 30 s ; en vente : on n’y touche pas');
  assert.equal(R.memory().c2, undefined, 'la carte vendue est oubliée');
  for (const h of market.history) h.end_at = end(40000); // 40 s plus tard
  due();
  await R.pass();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ type: 'tag', id: 'c1', extra: { tag: 'VENTE', add: true } }], 'finie il y a 40 s et revenue : étiquette remise ; pas revenue ou en vente : rien');
  assert.equal(R.memory().c4.tries, 1, 'pas revenue : 1er essai compté');
  assert.ok(R.memory().c4.nextAt > Date.now() + 20000, 'nouvel essai dans 30 s');
  assert.ok(R.memory().c5, 'la carte remise en vente reste suivie (si elle revient invendue, l’étiquette sera remise)');
  assert.equal(R.memory().c5.tries, 0);
  for (let k = 2; k <= 5; k++) { due(); await R.pass(); }
  assert.equal(R.memory().c4, undefined, 'après 5 essais : abandon');
  assert.ok(log.some(([lvl, t]) => lvl === 'error' && /« Pas revenue » invendue : l’étiquette VENTE n’a pas pu être remise après 5 essais/.test(t)), 'erreur au journal');
  assert.ok(log.some(([, t]) => /« Pas revenue » invendue : la carte n’est pas encore revenue.*essai 4\/5/.test(t)), 'chaque essai raté est noté');
  env.close();
});

test('collection du jeu : en mode sélection (pas d\'étoile), les cartes redessinées gardent leur moyenne, et le ⚡ revient avec l\'étoile', async () => {
  const rows = [{ id: 'i1', card_id: 'k1', count: 1, starred: false, tags: [], card: { wikipedia_title: 'Alpha', rarity: 'rare', id: 'k1' } }];
  const env = createEnv({ fetchImpl: async (u) => (/\/(sales|price-history)/.test(String(u)) ? json({ summary: { R: { average: 42, count: 5, latest: 40 } } })
    : String(u).includes('/api/my-collection') ? json({ collection: rows }) : json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] })) });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/collection');
  const tile = (star) => `<div class="relative isolate group"><div class="cursor-pointer rounded-2xl overflow-hidden relative"><div class="absolute top-2 left-2">R</div>${star ? '<div class="absolute top-2 right-2"><button aria-label="Ajouter aux favoris (x)"></button></div>' : '<div class="absolute top-2 right-2"><input type="checkbox"></div>'}<h3>Alpha</h3></div></div>`;
  w.document.body.innerHTML = `<main><input placeholder="Rechercher par titre ou catégorie..."><div class="flex flex-wrap justify-center">${tile(false)}</div></main>`;
  for (const f of WMX.features) if (['collection-native', 'quick-auction'].includes(f.name)) await f.init?.();
  await WMX.prices.fetchOne('k1');
  for (let i = 0; i < 40 && !/42 W/.test(w.document.querySelector('.wmx-nt-price')?.textContent || ''); i++) await sleep(200);
  assert.match(w.document.querySelector('.wmx-nt-price')?.textContent, /^Moy\. 42 W ✓$/, 'moyenne affichée même sans étoile (mode sélection), avec l’icône « à jour »');
  assert.equal(w.document.querySelectorAll('.wmx-nt-bolt').length, 0, 'pas de ⚡ sans étoile');
  // Sortie du mode sélection : la carte est redessinée avec son étoile, le ⚡ apparaît et la moyenne est toujours là.
  w.document.querySelector('.flex-wrap').innerHTML = tile(true);
  for (let i = 0; i < 30 && !w.document.querySelector('.wmx-nt-bolt'); i++) await sleep(200);
  assert.ok(w.document.querySelector('.wmx-nt-bolt'), '⚡ de retour avec l’étoile');
  assert.match(w.document.querySelector('.wmx-nt-price')?.textContent, /^Moy\. 42 W/);
  env.close();
});

test('collection du jeu : prix et bouton ⚡ ajoutés sur les cartes, barre des prix au-dessus de la recherche', async () => {
  const rows = [
    { id: 'i1', card_id: 'k1', count: 1, starred: false, tags: [], card: { wikipedia_title: 'Alpha', rarity: 'rare', id: 'k1' } },
    { id: 'i2', card_id: 'k2', count: 1, starred: true, tags: [], card: { wikipedia_title: 'Beta', rarity: 'commun', id: 'k2' } },
  ];
  const env = createEnv({ fetchImpl: async (u) => (/\/(sales|price-history)/.test(String(u)) ? json({ summary: { R: { average: 42, count: 5, latest: 40 }, C: { average: 3, count: 9, latest: 3 } } })
    : String(u).includes('/api/my-collection') ? json({ collection: rows }) : json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] })) });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/collection');
  const tile = (title, r, starLabel) => `<div class="relative isolate group"><div class="cursor-pointer rounded-2xl overflow-hidden relative">
    <div class="absolute top-2 left-2">${r}</div><div class="absolute top-2 right-2"><button aria-label="${starLabel}"></button></div><h3>${title}</h3></div></div>`;
  w.document.body.innerHTML = `<main><input placeholder="Rechercher par titre ou catégorie..."><div class="flex flex-wrap justify-center">${tile('Alpha', 'R', 'Ajouter aux favoris (x)')}${tile('Beta', 'C', 'Retirer des favoris (x)')}</div></main>`;
  for (const f of WMX.features) if (['collection-native', 'quick-auction'].includes(f.name)) await f.init?.();
  await sleep(600);
  assert.ok(w.document.querySelector('.wmx-nt-bar'), 'barre des prix présente');
  assert.ok(w.document.querySelector('.wmx-nt-bar').compareDocumentPosition(w.document.querySelector('input')) & 4, 'barre avant la recherche');
  // Les prix n'arrivent qu'une fois demandés : on les charge pour vérifier l'affichage.
  await WMX.prices.fetchOne('k1');
  await WMX.prices.fetchOne('k2');
  for (let i = 0; i < 40 && ![...w.document.querySelectorAll('.wmx-nt-price')].every((c) => /\d W ✓$/.test(c.textContent)); i++) await sleep(200);
  const chips = [...w.document.querySelectorAll('.wmx-nt-price')].map((c) => c.textContent);
  assert.deepEqual(chips, ['Moy. 42 W ✓', 'Moy. 3 W ✓'], 'moyennes avec l’icône « à jour »');
  const bolts = [...w.document.querySelectorAll('.wmx-nt-bolt')];
  assert.equal(bolts.length, 2);
  assert.equal(bolts[0].disabled, false);
  assert.equal(bolts[1].disabled, true, 'carte favorite : enchère rapide verrouillée');
  env.close();
});

test('enchères terminées : visibles 15 s puis retirées du tableau et du décompte', async () => {
  const old = auction('o1', { seller_id: 'other', current_bid: 5, current_bidder_id: ME, end_at: new Date(Date.now() - 40_000).toISOString() });
  const live = auction('o2', { seller_id: 'other', current_bid: 5, current_bidder_id: ME, end_at: inMin(30) });
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [old, live], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  for (const f of WMX.features) await f.init?.();
  await sleep(3400);
  w.document.querySelector('.wmx-dial').click();
  await sleep(100);
  assert.equal(w.document.querySelectorAll('.wmx-auc-row').length, 1, 'l\'enchère terminée depuis 40 s a disparu');
  assert.match(w.document.querySelector('.wmx-dial').textContent, /1 mise/);
  env.close();
});

test('file d\'attente : liste des opérations au survol, retrait d\'une opération en attente', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  const items = ['A', 'B', 'C'].map((n, i) => ({ card_id: 'k' + i, title: 'Carte ' + n, rarity: 'R' }));
  WMX.quick.bulk('favorite', items, { want: 'on' });
  await sleep(400);
  const rows = () => [...w.document.querySelectorAll('.wmx-qrow')];
  assert.equal(rows().length, 3);
  assert.ok(rows()[0].classList.contains('cur'), 'la première est en cours');
  assert.equal(rows()[0].querySelector('.wmx-qx'), null, 'on ne retire pas l\'opération en cours');
  rows()[1].querySelector('.wmx-qx').click();
  await sleep(50);
  assert.deepEqual(rows().map((r) => r.querySelector('.wmx-qt').textContent), ['Carte A', 'Carte C']);
  assert.match(w.document.querySelector('.wmx-qtext').textContent, /File 0\/2/);
  env.close();
});

test('tableau des enchères : une enchère qui sort de la liste ne provoque pas de boucle', async () => {
  // Terminée depuis 14,2 s : encore affichée au chargement, retirée 0,8 s plus tard (tick → renderAll → tick…).
  const edge = auction('e1', { seller_id: 'other', current_bid: 5, current_bidder_id: ME, end_at: new Date(Date.now() - 14_200).toISOString() });
  const live = auction('e2', { seller_id: 'other', current_bid: 5, current_bidder_id: ME, end_at: inMin(30) });
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [edge, live], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  const errors = [];
  w.addEventListener('error', (e) => errors.push(e.message));
  for (const f of WMX.features) await f.init?.();
  await sleep(5500); // charge, puis franchit la limite des 15 s
  w.document.querySelector('.wmx-dial').click();
  await sleep(200);
  assert.deepEqual(errors, []);
  assert.equal(w.document.querySelectorAll('.wmx-auc-row').length, 1);
  env.close();
});

test('annuler une vente : le bouton indique tout de suite « Annulation… » et se bloque', async () => {
  const sale = auction('c1', { current_bid: null, end_at: inMin(30) });
  const env = createEnv({ fetchImpl: async () => json({ selling: [sale], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  for (const f of WMX.features) await f.init?.();
  await sleep(3400);
  w.document.querySelector('.wmx-dial').click();
  await sleep(100);
  const btn = w.document.querySelector('.wmx-auc-cancel');
  assert.equal(btn.textContent, 'Annuler');
  btn.click();
  assert.match(btn.textContent, /Annulation/);
  assert.equal(btn.disabled, true, 'bloqué : pas de clics répétés');
  assert.ok(btn.querySelector('.wmx-dots'));
  await sleep(300); // laisse l'annulation entrer dans la file avant de fermer la fenêtre de test
  env.close();
});

test('assistant de vente : remplit les emplacements libres avec les cartes étiquetées, jamais sans réglage', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [auction('x1', { card_id: 'busy' })], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { WMX } = env;
  const card = (id, tag, over = {}) => ({ card_id: id, title: 'Carte ' + id, rarity: 'R', count: 1, starred: false, tags: [{ name: tag }], ...over });
  WMX.inventory.items = () => [card('busy', 'VENTE'), card('k1', 'VENTE'), card('k2', 'VENTE'), card('k3', 'VENTE'), card('fav', 'VENTE', { starred: true }), card('autre', 'Animaux')];
  WMX.inventory.isLoading = () => false;
  const got = [];
  WMX.quick.bulk = (type, items) => got.push(type, ...items.map((i) => i.card_id));
  await WMX.autoSell.tick();
  assert.deepEqual(got, [], 'désactivé par défaut : aucune mise en vente');
  Object.assign(WMX.settings, { autoSell: true, autoSellTags: 'vente', autoSellMax: 3 });
  await WMX.autoSell.tick();
  assert.deepEqual(got, ['launch', 'k1', 'k2'], '3 enchères visées, 1 déjà en cours : 2 cartes étiquetées, ni la favorite ni l\'autre étiquette');
  env.close();
});

test('journal d\'activité : entrées en série, rapport copiable', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { WMX } = env;
  await Promise.all([WMX.journal.add('File', 'Mise en vente : A — réussie'), WMX.journal.add('File', 'Annulation : B — échec : lent', 'error')]);
  const list = await WMX.journal.list();
  assert.equal(list.length, 2);
  const rep = await WMX.journal.report();
  assert.match(rep, /\[error\] File — Annulation : B — échec : lent/);
  await WMX.journal.clear();
  assert.equal((await WMX.journal.list()).length, 0);
  env.close();
});

test('réglages : les étiquettes de l\'assistant se choisissent dans un menu déroulant des étiquettes du compte', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  const card = (id, ...tags) => ({ card_id: id, title: id, rarity: 'R', count: 1, starred: false, tags: tags.map((name) => ({ name })) });
  WMX.inventory.items = () => [card('a', 'VENTE'), card('b', 'VENTE', 'Animaux'), card('c', 'Sport')];
  WMX.openSettings('Assistant de vente');
  const btn = w.document.querySelector('.wmx-tagbtn');
  assert.match(btn.textContent, /VENTE/, 'la sélection actuelle est affichée');
  btn.click();
  const opts = [...w.document.querySelectorAll('.wmx-tagopt')];
  assert.deepEqual(opts.map((o) => o.querySelector('span').textContent), ['Animaux', 'Sport', 'VENTE'], 'les étiquettes du compte, triées');
  assert.equal(opts[2].querySelector('small').textContent, '2', 'avec leur nombre de cartes');
  opts[1].querySelector('input').click();
  assert.match(btn.textContent, /VENTE, Sport/);
  const panel = w.document.querySelector('.wmx-tagpanel');
  assert.ok(panel.style.maxHeight && (panel.style.top !== 'auto' || panel.style.bottom !== 'auto'), 'la liste est placée par rapport à l\'écran, avec une hauteur adaptée (jamais coupée par la fenêtre)');
  btn.click();
  assert.equal(panel.hidden, true, 'un second clic referme la liste');
  env.close();
});

test('style de carte : appliqué à toute carte du jeu (marché, échanges…), retiré quand on le désactive', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  const card = (r) => `<div class="relative rounded-2xl overflow-hidden"><img src="a.jpg"><div class="absolute h-[45%] z-20"></div><div class="absolute top-2 left-2 z-30">${r}</div><div class="absolute top-[45%] z-20"><h3>Titre</h3></div></div>`;
  w.document.body.innerHTML = `<main>${card('UR')}${card('C')}<div class="wmx-modal">${card('L')}</div><div class="relative"><img><div class="absolute h-[45%]"></div></div></main>`;
  WMX.cardStyle.scan();
  const cs = [...w.document.querySelectorAll('main > div.rounded-2xl')];
  assert.ok(cs.every((c) => c.classList.contains('wmx-sty') && c.querySelector('.wmx-sty-sheen')), 'les cartes reconnues à leur structure sont stylées');
  assert.equal(cs[0].dataset.wmxR, 'UR');
  assert.equal(cs[1].dataset.wmxR, 'C');
  assert.equal(w.document.querySelector('.wmx-modal .wmx-sty'), null, 'jamais dans les fenêtres de l\'extension');
  assert.equal(w.document.querySelectorAll('.wmx-sty').length, 2, 'ni sur un élément qui n\'est pas une carte');
  WMX.settings.cardStyle = false;
  WMX.cardStyle.scan();
  assert.equal(w.document.querySelectorAll('.wmx-sty, .wmx-sty-sheen').length, 0, 'style désactivé : tout est retiré');
  env.close();
});

test('style de carte : inclinaison 3D sur toutes les cartes stylées au passage de la souris, remise à zéro en la quittant', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  const card = (r) => `<div class="relative rounded-2xl overflow-hidden"><img src="a.jpg"><div class="absolute h-[45%] z-20"></div><div class="absolute top-2 left-2 z-30">${r}</div><div class="absolute top-[45%] z-20"><h3>Titre</h3></div></div>`;
  w.document.body.innerHTML = `<main>${card('C')}${card('UR')}</main>`;
  WMX.features.find((f) => f.name === 'card-style').init(); // le harnais ne lance pas content.js : on démarre la fonction nous-mêmes
  const [a, b] = [...w.document.querySelectorAll('main > div.rounded-2xl')];
  const move = (el) => el.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true, clientX: 5, clientY: 5 }));
  const wait = () => new Promise((r) => setTimeout(r, 80));
  move(a); await wait();
  assert.ok(a.style.getPropertyValue('--wmx-tx') && a.style.getPropertyValue('--wmx-ty'), 'une carte ordinaire reçoit ses angles d\'inclinaison');
  move(b); await wait();
  assert.equal(a.style.getPropertyValue('--wmx-tx'), '', 'la carte quittée est remise à plat');
  assert.ok(b.style.getPropertyValue('--wmx-tx'), 'la nouvelle carte survolée s\'incline');
  b.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true, clientX: 5, clientY: 5 }));
  w.document.body.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true }));
  await wait();
  assert.equal(b.style.getPropertyValue('--wmx-tx'), '', 'en sortant des cartes, tout est remis à zéro');
  assert.ok(w.document.documentElement.classList.contains('wmx-tilt'), 'collection : mouvement au survol actif');
  // Le marché (listes) reste calme ; la fiche d'une enchère précise, les échanges et les paquets bougent.
  const goes = async (p) => { w.history.pushState({}, '', p); WMX.cardStyle.scan(); await wait(); return w.document.documentElement.classList.contains('wmx-tilt'); };
  for (const p of ['/marketplace', '/marketplace?tab=mine', '/marketplace/history']) {
    assert.equal(await goes(p), false, `${p} : pas de mouvement`);
    assert.ok(w.document.documentElement.classList.contains('wmx-calm'), `${p} : le zoom natif du jeu est coupé (classe wmx-calm)`);
  }
  move(a); await wait();
  assert.equal(a.style.getPropertyValue('--wmx-tx'), '', 'sur le marché, le pointeur n\'incline rien');
  for (const p of ['/marketplace/3f9c2a10-5b7e-4c11-9d2a-0a1b2c3d4e5f', '/trades', '/pulls', '/collection']) {
    assert.equal(await goes(p), true, `${p} : mouvement actif`);
    assert.equal(w.document.documentElement.classList.contains('wmx-calm'), false, `${p} : pas de page calme`);
  }
  env.close();
});

test('carte shiny (« L✦ shiny ») : rareté Légendaire reconnue, traitement d\'exception, retiré avec le style', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  assert.equal(WMX.normRarity('L✦ shiny'), 'L', 'le texte de la pastille shiny donne la rareté');
  assert.equal(WMX.normRarity('UR'), 'UR');
  assert.equal(WMX.normRarity('rare'), 'R', 'les mots complets passent toujours');
  assert.equal(WMX.normRarity('rien'), null);
  const card = (cls, badge) => `<div class="relative rounded-2xl overflow-hidden ${cls}"><img src="a.jpg"><div class="absolute h-[45%] z-20"></div>${badge}<div class="absolute top-[45%] z-20"><h3>Titre</h3></div></div>`;
  const shinyBadge = '<div class="shiny-badge absolute top-2 left-2">L<span aria-hidden="true">✦</span><span class="sr-only"> shiny</span></div>';
  w.document.body.innerHTML = `<main>${card('shiny-card', shinyBadge)}${card('', '<div class="absolute top-2 left-2">L</div>')}</main>`;
  WMX.cardStyle.scan();
  const [shiny, plain] = [...w.document.querySelectorAll('main > div.rounded-2xl')];
  assert.equal(shiny.dataset.wmxR, 'L', 'la carte shiny est une Légendaire (pas une Commune)');
  assert.equal(shiny.dataset.wmxShiny, '1');
  assert.ok(['veil', 'motes', 'drift', 'glare'].every((k) => shiny.querySelector(`.wmx-sty-${k}`)), 'voile sombre, points noirs (deux couches) et reflet');
  assert.equal(plain.dataset.wmxShiny, undefined, 'une Légendaire ordinaire n\'a pas le traitement shiny');
  WMX.cardStyle.scan();
  assert.equal(shiny.querySelectorAll('.wmx-sty-veil').length, 1, 'rien n\'est ajouté en double au balayage suivant');
  WMX.settings.cardStyle = false;
  WMX.cardStyle.scan();
  assert.equal(w.document.querySelectorAll('.wmx-sty-shiny, [data-wmx-shiny]').length, 0, 'style désactivé : tout est retiré');
  env.close();
});

test('révélation des paquets : la face des cartes reprend cadre, vagues et reflet du style de carte', async () => {
  const env = createEnv({ fetchImpl: async () => json({ summary: {} }) });
  const { w, WMX } = env;
  Object.assign(WMX.settings, { speed: 'instant' });
  const cards = [{ id: 'r1', wikipedia_title: 'Carte UR', rarity: 'UR' }, { id: 'r2', wikipedia_title: 'Carte C', rarity: 'C' }];
  const s = WMX.revealSession();
  s.addPack(cards);
  await s.finish();
  const faces = [...w.document.querySelectorAll('.wmx-face')];
  assert.equal(faces.length, 2);
  assert.ok(faces.every((f) => f.classList.contains('wmx-sty-rv') && f.querySelector('.wmx-sty-sheen') && f.querySelector('.wmx-sty-waves')), 'cadre, vagues et reflet sur chaque face');
  s.close();
  WMX.settings.cardStyle = false;
  const s2 = WMX.revealSession();
  s2.addPack(cards);
  await s2.finish();
  assert.equal(w.document.querySelectorAll('.wmx-face.wmx-sty-rv').length, 0, 'style désactivé : faces simples');
  s2.close();
  env.close();
});

test('prix : une erreur 503 du jeu surchargé est réessayée au lieu d\'abandonner le prix', async () => {
  let n = 0;
  const env = createEnv({ files: ['src/lib/namespace.js', 'src/lib/storage.js', 'src/lib/logic.js', 'src/lib/dom.js', 'src/features/stats.js', 'src/features/prices.js'],
    fetchImpl: async () => (++n <= 2 ? json({}, 503) : json({ summary: { R: { average: 12, count: 5, latest: 11 } } })) });
  const { WMX } = env;
  await WMX.prices.load();
  const r = await WMX.prices.fetchOne('lent');
  assert.ok(r.summary, 'le prix finit par arriver');
  assert.equal(n, 3, 'deux erreurs puis un succès');
  assert.equal(WMX.prices.get('lent', 'R').avg, 12);
  env.close();
});

test('prix : la carte sur laquelle on clique ⚡ passe devant le chargement des prix de l\'ouverture', async () => {
  const seen = [];
  const env = createEnv({ files: ['src/lib/namespace.js', 'src/lib/storage.js', 'src/lib/logic.js', 'src/lib/dom.js', 'src/features/stats.js', 'src/features/prices.js'],
    fetchImpl: async (u) => { seen.push(String(u).match(/cards\/([^/]+)\//)[1]); return json({ summary: { R: { average: 5, count: 3, latest: 5 } } }); } });
  const { WMX } = env;
  await WMX.prices.load();
  await WMX.prices.prefetch(['a', 'b', 'c', 'd'].map((id) => ({ id, rarity: 'R' })));
  await WMX.prices.fetchOne('d'); // déjà demandée (en fin de file) : elle doit passer devant
  assert.equal(seen[seen.length - 1], 'd');
  assert.ok(seen.indexOf('d') <= 1, 'servie juste après celle en cours, avant b et c : ' + seen.join(','));
  env.close();
});

test('assistant de vente : « Lancer » relit les étiquettes même pendant une relecture complète de la collection, et attend une passe en cours', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { WMX } = env;
  const card = (id, rarity) => ({ card_id: id, title: 'Carte ' + id, rarity, count: 1, starred: false, tags: [{ name: 'VENTE' }] });
  let items = [];
  WMX.inventory.items = () => items;
  WMX.inventory.isLoading = () => true; // relecture complète en cours (plusieurs minutes sur le vrai jeu)
  const syncs = [];
  WMX.inventory.syncTagged = async (tags, opts) => { syncs.push(!!opts?.force); items = [card('L1', 'L')]; return true; }; // la Légendaire étiquetée juste avant
  Object.assign(WMX.settings, { autoSell: true, autoSellTags: 'VENTE', autoSellMax: 3, autoSellPriorityRar: 'L', autoSellStrict: true });
  const got = [];
  WMX.quick.bulk = (type, list) => got.push(...list.map((i) => i.card_id));
  await WMX.autoSell.tick(); // passe normale : pendant la relecture complète, pas de relecture des étiquettes
  assert.deepEqual(syncs, []);
  assert.deepEqual(got, []);
  await WMX.autoSell.runNow();
  assert.deepEqual(syncs, [true], '« Lancer » force la relecture des étiquettes');
  assert.deepEqual(got, ['L1'], 'la Légendaire étiquetée juste avant est mise en vente');
  env.close();
});

test('assistant de vente : l\'état publié dit pourquoi rien n\'est mis en vente, et « Lancer maintenant » refait une passe', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  const card = (id, over = {}) => ({ card_id: id, title: 'Carte ' + id, rarity: 'R', count: 1, starred: true, tags: [{ name: 'VENTE' }], ...over });
  WMX.inventory.items = () => [card('f1'), card('f2')];
  Object.assign(WMX.settings, { autoSell: true, autoSellTags: 'VENTE', autoSellMax: 3 });
  const got = [];
  WMX.quick.bulk = (type, items) => got.push(...items.map((i) => i.card_id));
  const box = WMX.autoSell.footer();
  assert.match(box.textContent, /en attente d’un onglet actif/, 'avant la première passe');
  await WMX.autoSell.tick();
  assert.match(box.querySelector('.wmx-as-txt').textContent, /aucune carte éligible sur 2 étiquetées/);
  assert.deepEqual(got, []);
  WMX.autoSell.openPanel();
  const txt = w.document.querySelector('.wmx-aspanel').textContent;
  assert.match(txt, /2 favorite \(verrouillée\)/, 'la raison est détaillée dans la fenêtre');
  WMX.inventory.items = () => [card('f1', { starred: false })];
  await WMX.autoSell.runNow();
  assert.deepEqual(got, ['f1'], '« Lancer maintenant » refait une passe tout de suite');
  assert.match(box.querySelector('.wmx-as-txt').textContent, /1 carte mise en file/);
  env.close();
});

test('réglages : l’ancien coefficient du prix de départ devient un pourcentage', () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { WMX } = env;
  assert.equal(WMX.migrateSettings({ quickCoef: 0.9 }).quickPct, -10);
  assert.equal(WMX.migrateSettings({ quickCoef: 1.1 }).quickPct, 10);
  assert.equal(WMX.migrateSettings({ quickCoef: 2 }).quickPct, 100);
  assert.equal(WMX.migrateSettings({ quickCoef: 0.9, quickPct: 5 }).quickPct, 5, 'un pourcentage déjà choisi est gardé');
  assert.equal('quickCoef' in WMX.migrateSettings({ quickCoef: 0.9 }), false);
  env.close();
});

test('réglages : « Appliquer » n\'enregistre que les réglages modifiés (n\'écrase pas ceux d\'un autre onglet)', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  Object.assign(WMX.settings, { autoSell: false, quickPct: -10 });
  WMX.openSettings('Enchère rapide'); // cet onglet a une copie ancienne : autoSell = false
  await WMX.store.set('wmxSettings', { ...WMX.settings, autoSell: true }); // un autre onglet vient d'activer l'assistant
  const input = w.document.querySelector('input[type=number]');
  const row = [...w.document.querySelectorAll('.wmx-setrow')].find((r) => /Prix de départ par rapport/.test(r.textContent));
  const coef = row.querySelector('input');
  coef.value = '-20'; coef.dispatchEvent(new w.Event('change', { bubbles: true }));
  [...w.document.querySelectorAll('.wmx-modal footer button')].find((b) => b.textContent === 'Appliquer').click();
  await sleep(100);
  const saved = await WMX.store.get('wmxSettings', {});
  assert.equal(saved.quickPct, -20, 'le réglage modifié est enregistré');
  assert.equal(saved.quickCoef, undefined, 'plus d’ancien coefficient');
  assert.equal(saved.autoSell, true, 'celui de l\'autre onglet est conservé');
  assert.ok(input);
  env.close();
});

test('assistant de vente : ne remet jamais en vente une carte que le jeu dit ne plus posséder (vendue)', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }],
    history: [{ id: 'h1', card_id: 'vendue', status: 'settled_sold', owned: false }, { id: 'h2', card_id: 'revenue', status: 'settled_unsold', owned: true }] }) });
  const { w, WMX } = env;
  const card = (id) => ({ card_id: id, title: 'Carte ' + id, rarity: 'R', count: 1, starred: false, tags: [{ name: 'VENTE' }] });
  WMX.inventory.items = () => [card('vendue'), card('revenue'), card('autre')];
  Object.assign(WMX.settings, { autoSell: true, autoSellTags: 'VENTE', autoSellMax: 5 });
  const got = [];
  WMX.quick.bulk = (type, items) => got.push(...items.map((i) => i.card_id));
  const gone = [];
  w.addEventListener('wmx:discard', (e) => gone.push(e.detail.card_id));
  await WMX.autoSell.tick();
  assert.deepEqual(got.sort(), ['autre', 'revenue'], 'la carte vendue n\'est pas choisie, celle revenue invendue l\'est');
  assert.deepEqual(gone, ['vendue'], 'elle est retirée de l\'inventaire en mémoire');
  WMX.autoSell.openPanel();
  assert.match(w.document.querySelector('.wmx-aspanel').textContent, /plus dans votre collection/);
  env.close();
});

test('assistant de vente : charge lui-même la collection (hors page Collection) et affiche le prix par défaut des cartes sans vente', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { WMX } = env;
  const card = (id) => ({ card_id: id, title: 'Carte ' + id, rarity: 'R', count: 1, starred: false, tags: [{ name: 'VENTE' }] });
  let list = [];
  let ensured = 0;
  WMX.inventory.ensure = async () => { ensured += 1; list = [card('x1')]; };
  WMX.inventory.items = () => list;
  Object.assign(WMX.settings, { autoSell: true, autoSellTags: 'VENTE', autoSellMax: 3 });
  const got = [];
  WMX.quick.bulk = (type, items) => got.push(...items.map((i) => i.card_id));
  await WMX.autoSell.tick();
  assert.equal(ensured, 1, 'la passe charge la collection si la page ne l\'a pas fait');
  assert.deepEqual(got, ['x1'], 'et choisit ses cartes dedans');
  WMX.prices.has = () => true;
  WMX.prices.get = () => null;
  assert.match(WMX.quick.hint({ card_id: 'x1', rarity: 'R' }), /10 W .*aucune vente/, 'prix par défaut annoncé dans l\'infobulle du ⚡');
  env.close();
});

test('ouverture auto : un rechargement de la page ne l\'arrête pas, les cartes déjà tirées sont gardées, le stock est estimé', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  mem.autoRun = { on: true, t: Date.now() - 20000, buffer: [{ id: 'c1' }, { id: 'c2' }], opened: 2 };
  mem.packsSeen = { packs: 3, max: 10, nextIn: 100, t: Date.now() - 250000 }; // vu il y a ~4 min : 1 paquet de plus
  const f = WMX.features.find((x) => x.name === 'boosters');
  assert.ok(f.match.test('/marketplace'), 'le menu des paquets existe sur toutes les pages, pas seulement sur Paquets');
  await f.init();
  await sleep(1300);
  assert.ok(w.document.documentElement.classList.contains('wmx-auto-on'), 'l\'ouverture auto a repris après le rechargement');
  assert.equal(w.document.querySelector('.wmx-fab-count').textContent, '2', 'avec les paquets déjà ouverts');
  assert.equal(w.document.querySelector('.wmx-fab-txt b').textContent, '~4/10', 'stock estimé depuis la dernière visite de la page Paquets');
  assert.equal((await WMX.store.get('autoRun', null)).buffer.length, 2, 'les cartes mises de côté restent mémorisées');
  env.close();
});

test('ouverture auto : une trace ancienne n\'est pas relancée, mais les cartes tirées sont montrées', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  mem.autoRun = { on: true, t: Date.now() - 10 * 60000, buffer: [{ id: 'c1' }], opened: 1 };
  let shown = null;
  WMX.reveal = (cards) => { shown = cards; };
  await WMX.features.find((x) => x.name === 'boosters').init();
  await sleep(300);
  assert.ok(!w.document.documentElement.classList.contains('wmx-auto-on'), 'pas de reprise après une longue absence');
  assert.deepEqual(shown, [{ id: 'c1' }], 'les cartes déjà tirées sont montrées');
  assert.equal(await WMX.store.get('autoRun', null), null, 'la trace est effacée');
  env.close();
});

test('bulle des enchères : la pastille est visible dès le chargement, même si les enchères tardent à arriver', async () => {
  const env = createEnv({ fetchImpl: async () => { throw new Error('jeu lent'); } });
  const { w, WMX } = env;
  WMX.features.find((x) => x.name === 'auctions').init();
  await sleep(1300);
  const bubble = w.document.querySelector('.wmx-bubble');
  assert.equal(bubble.hidden, false, 'la bulle est affichée sans attendre le premier chargement réussi');
  assert.match(bubble.querySelector('.wmx-dial-txt').textContent, /…/, 'avec un état « chargement », pas de faux zéros');
  env.close();
});

test('jeu lent : si le jeu efface <body> en finissant de s\'afficher, la bulle des enchères et le menu des paquets sont remis', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  WMX.features.find((x) => x.name === 'auctions').init();
  await WMX.features.find((x) => x.name === 'boosters').init();
  assert.ok(w.document.querySelector('.wmx-bubble') && w.document.querySelector('.wmx-panel'), 'présents au départ');
  w.document.body.replaceChildren(); // le jeu remplace le contenu de la page
  assert.equal(w.document.querySelector('.wmx-bubble'), null, 'effacés');
  await sleep(1300);
  assert.ok(w.document.querySelector('.wmx-bubble'), 'la bulle des enchères est revenue');
  assert.ok(w.document.querySelector('.wmx-panel') && w.document.querySelector('.wmx-pdial'), 'le menu des paquets aussi');
  env.close();
});

test('ouverture auto : l\'échéance survit au rechargement, et changer l\'intervalle la recalcule une seule fois', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  const due = Date.now() + 7 * 60000;
  mem.autoRun = { on: true, t: Date.now() - 5000, buffer: [], opened: 0, nextAt: due };
  await WMX.features.find((x) => x.name === 'boosters').init();
  await sleep(300);
  assert.equal((await WMX.store.get('autoRun', null)).nextAt, due, 'l\'échéance d\'avant le rechargement est conservée (pas de nouveau tirage au sort)');
  const [min, max] = w.document.querySelectorAll('.wmx-body input[type=number]');
  min.value = '1'; max.value = '1'; max.dispatchEvent(new w.Event('change', { bubbles: true }));
  await sleep(100);
  const after = (await WMX.store.get('autoRun', null)).nextAt;
  assert.ok(after > Date.now() + 50000 && after < Date.now() + 70000, 'intervalle 1–1 min : échéance recalculée à ~1 min');
  env.close();
});

test('statistiques : retenues pendant l\'ouverture auto (pas de spoil de la répartition), comptées d\'un coup à l\'arrêt', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { WMX } = env;
  WMX.stats.hold();
  WMX.stats.autoOpening = true; // paquets ouverts PAR l'ouverture auto
  await WMX.stats.record([{ rarity: 'UR' }, { rarity: 'C' }]);
  await WMX.stats.record([{ rarity: 'C' }]);
  WMX.stats.autoOpening = false;
  let s = await WMX.stats.get();
  assert.equal(s.cards, 0, 'rien n\'est compté pendant l\'ouverture');
  assert.equal(s.rarity.UR, 0, 'l\'UR tirée ne se voit pas dans la répartition');
  assert.equal(await WMX.stats.heldCount(), 2, 'deux paquets en attente');
  // Un paquet ouvert à la main pendant que l'ouverture auto tourne : compté tout de suite (avant : retenu lui aussi, rien n'était compté).
  await WMX.stats.record([{ rarity: 'SR' }]);
  assert.equal((await WMX.stats.get()).rarity.SR, 1, 'paquet ouvert à la main : compté aussitôt');
  await WMX.stats.release();
  s = await WMX.stats.get();
  assert.equal(s.packs, 3); assert.equal(s.cards, 4); assert.equal(s.rarity.UR, 1); assert.equal(s.rarity.C, 2);
  await WMX.stats.record([{ rarity: 'R' }]);
  assert.equal((await WMX.stats.get()).rarity.R, 1, 'ensuite, l\'enregistrement redevient immédiat');
  env.close();
});

test('stock plein hors de la page Paquets : avertissement et bouton pour y retourner (auto active, sans ouverture en parallèle) ; avec elle, pas d’avertissement (l’auto ouvre les paquets)', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  WMX.settings.openParallel = false;
  mem.autoRun = { on: true, t: Date.now() - 3000, buffer: [], opened: 0, nextAt: Date.now() + 5 * 60000 };
  mem.packsSeen = { packs: 10, max: 10, nextIn: null, t: Date.now() - 60000 };
  const nav = [];
  w.addEventListener('wmx:navigate', (e) => nav.push(e.detail));
  await WMX.features.find((x) => x.name === 'boosters').init();
  await sleep(1300);
  const warn = w.document.querySelector('.wmx-fullwarn');
  assert.equal(warn.hidden, false, 'l\'avertissement est affiché');
  assert.match(warn.textContent, /Stock plein \(~10\/10\)/);
  warn.querySelector('button').click();
  assert.deepEqual(nav, ['/pulls'], 'le bouton ramène sur la page Paquets');
  assert.equal(WMX.RARITY_RGB.SR, '244 114 182', 'SR en rose');
  WMX.settings.openParallel = true;
  await sleep(1200);
  assert.equal(warn.hidden, true, 'ouverture en parallèle : l’auto s’en charge, pas d’avertissement');
  env.close();
});

test('bulle des enchères : colonnes adaptatives, titres vers le Marché, largeur réglable', async () => {
  const future = (m) => new Date(Date.now() + m * 60000).toISOString();
  const bid = { id: 'b1', status: 'active', card: { wikipedia_title: 'Carte B', rarity: 'C' }, end_at: future(30), base_amount: 5, current_bid: 6, current_bidder_id: 'x' };
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [bid], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  WMX.features.find((x) => x.name === 'auctions').init();
  await WMX.auctions.refresh();
  const nav = [];
  w.addEventListener('wmx:navigate', (e) => nav.push(e.detail));
  w.document.querySelector('.wmx-dial').click();
  await sleep(100);
  const panel = w.document.querySelector('.wmx-bubble-panel');
  assert.equal(panel.dataset.mode, 'one', 'une seule colonne quand il n\'y a pas de vente');
  assert.match(panel.textContent, /Mes enchères \(1\)/);
  assert.ok(!/Aucune vente/.test(panel.textContent), 'aucune note ni place vide pour la partie absente');
  assert.equal(w.document.querySelectorAll('.wmx-auc-col').length, 1);
  assert.equal(panel.querySelectorAll('.wmx-auc-note').length, 0);
  w.document.querySelector('.wmx-auc-h3link').click();
  assert.deepEqual(nav, ['/marketplace'], 'le titre mène au Marché');
  const grips = panel.querySelectorAll('.wmx-bubble-grip');
  assert.equal(grips.length, 4, 'un bord de chaque côté, en haut et en bas');
  env.close();
});

test('cadran des paquets : visible sur toutes les pages (menu replié), rouge avec une alerte quand le stock est plein même sans ouverture auto', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  mem.packsSeen = { packs: 10, max: 10, nextIn: null, t: Date.now() - 30000 };
  await WMX.features.find((x) => x.name === 'boosters').init(); // page « /collection » : pas la page Paquets
  await sleep(1300);
  const dial = w.document.querySelector('.wmx-pdial');
  assert.ok(dial && !dial.classList.contains('gone'), 'le cadran est visible hors de la page Paquets, sans ouverture auto');
  assert.equal(w.document.querySelector('.wmx-panel').hidden, true, 'le menu complet est replié');
  assert.ok(dial.classList.contains('full'), 'cadran rouge : stock plein');
  assert.match(dial.textContent, /~10\/10/);
  const warn = w.document.querySelector('.wmx-fullwarn');
  assert.equal(warn.hidden, false);
  assert.match(warn.textContent, /ne se régénèrent plus/, 'sans auto : le message invite à aller ouvrir les paquets');
  warn.querySelector('.wmx-qclear').click();
  assert.equal(warn.hidden, true, 'masquable');
  env.close();
});

test('bulle des enchères : hauteur réglable (mémorisée), en-tête et ligne de l\'assistant toujours présents, quatre bords à saisir', async () => {
  const future = (m) => new Date(Date.now() + m * 60000).toISOString();
  const bid = { id: 'b1', status: 'active', card: { wikipedia_title: 'Carte B', rarity: 'C' }, end_at: future(30), base_amount: 5, current_bid: 6, current_bidder_id: 'x' };
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [bid], won: [{ winner_id: ME }], history: [] }) });
  const { w, mem, WMX } = env;
  mem.auctionBubbleSize = { h: 300, one: 400 };
  WMX.features.find((x) => x.name === 'auctions').init();
  await sleep(50);
  await WMX.auctions.refresh();
  w.document.querySelector('.wmx-dial').click();
  await sleep(100);
  const panel = w.document.querySelector('.wmx-bubble-panel');
  assert.equal(panel.style.height, '300px', 'la hauteur choisie est reprise');
  assert.equal(panel.style.width, '400px', 'et la largeur de cette disposition');
  assert.equal(panel.querySelectorAll('.wmx-bubble-grip').length, 4, 'gauche, droite, haut, bas');
  assert.ok(panel.querySelector('.wmx-bubble-head') && panel.querySelector('.wmx-as-line'), 'en-tête et assistant de vente restent dans le panneau');
  assert.match(w.document.querySelector('.wmx-dial').textContent, /1 mise/, 'le cadran dit « mises »');
  assert.match(panel.querySelector('.wmx-bubble-head').textContent, /Enchères et ventes/, 'l\'en-tête garde « Enchères »');
  const grip = panel.querySelector('.wmx-bubble-grip.t');
  grip.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
  assert.equal(panel.style.height, '', 'double-clic : hauteur d\'origine');
  env.close();
});

test('menu des paquets : déplaçable (position mémorisée et reprise), bouton replier centré (chevrons dessinés), cadran au-dessus de celui des enchères', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  mem.panelPos = { x: 120, y: 90 };
  await WMX.features.find((x) => x.name === 'boosters').init();
  const panel = w.document.querySelector('.wmx-panel');
  assert.ok(panel.classList.contains('moved'), 'la position choisie est reprise');
  assert.equal(panel.style.left, '120px'); assert.equal(panel.style.top, '90px');
  assert.ok(panel.querySelector('.wmx-fold svg'), 'bouton replier : chevrons dessinés, centrés');
  panel.querySelector('.wmx-head').dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
  assert.equal(panel.classList.contains('moved'), false, 'double-clic sur l\'en-tête : retour à l\'emplacement d\'origine');
  assert.equal(await WMX.store.get('panelPos', 'absent'), 'absent', 'position effacée');
  env.close();
});

test('menu des paquets : ouvert depuis une autre page, il reste ouvert en arrivant sur la page Paquets (« Tout ouvrir » ne le referme pas)', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  mem.panelCollapsed = true; // préférence d'affichage de la page Paquets : replié
  await WMX.features.find((x) => x.name === 'boosters').init();
  const panel = w.document.querySelector('.wmx-panel');
  w.document.querySelector('.wmx-pdial').click();
  assert.ok(panel.classList.contains('open'), 'ouvert depuis le cadran');
  w.history.pushState({}, '', '/pulls');
  w.document.documentElement.dataset.wmxRoute = '/pulls';
  await sleep(80);
  assert.ok(panel.classList.contains('open'), 'toujours ouvert sur la page Paquets');
  // Comme la bulle des enchères : le cadran reste affiché menu ouvert, un nouveau clic le referme.
  const dial = w.document.querySelector('.wmx-pdial');
  assert.ok(!dial.classList.contains('gone') && dial.classList.contains('on'), 'cadran toujours affiché (enfoncé) menu ouvert');
  assert.equal(dial.getAttribute('aria-expanded'), 'true');
  dial.click();
  assert.ok(!panel.classList.contains('open'), 'second clic sur le cadran : menu refermé');
  assert.ok(!dial.classList.contains('on'));
  env.close();
});

test('tableau de bord : solde du jeu affiché à gauche des Paramètres (tenu à jour) ; clic : boutique du jeu', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  w.document.body.insertAdjacentHTML('beforeend', '<div class="fixed top-0 right-0 z-50"><button aria-label="Ouvrir la boutique WikiBidous" title="113 901 wikibidous — Ouvrir la boutique"><svg></svg>113 901</button></div>');
  let shop = 0;
  w.document.querySelector('button[aria-label="Ouvrir la boutique WikiBidous"]').addEventListener('click', () => { shop += 1; });
  await WMX.dashboard.open();
  const bal = w.document.querySelector('#wmx-dashboard .wmx-dash-bal');
  assert.ok(bal && !bal.hidden, 'solde affiché');
  assert.equal(bal.textContent, '113 901W');
  assert.equal(bal.nextElementSibling.textContent, '⚙', 'juste à gauche des Paramètres');
  w.document.querySelector('button[aria-label="Ouvrir la boutique WikiBidous"]').lastChild.textContent = '120 000';
  await sleep(1100);
  assert.equal(bal.querySelector('span').textContent, '120 000', 'tenu à jour');
  bal.click();
  assert.equal(shop, 1, 'boutique du jeu ouverte');
  assert.ok(w.document.querySelector('#wmx-dashboard').hidden, 'tableau de bord quitté');
  env.close();
});

test('mise automatique « sous un délai » : remise à chaque surenchère adverse tant que le compteur est sous le délai', async () => {
  const a = auction('b9', { seller_id: 'other', current_bid: 8, current_bidder_id: 'rival', end_at: inMin(0.3) }); // ~18 s restantes, délai de 35 s
  let clicks = [];
  const fetchImpl = async (url) => {
    const bid = 8 + 2 * clicks.length; // chaque mise de ma part est aussitôt surenchérie par un rival
    if (/\/api\/marketplace\/b9/.test(String(url))) return json({ auction: { current_bidder_id: 'rival', current_bid: bid, status: 'active' } });
    return json({ selling: [], bidding: [{ ...a, current_bid: bid }], won: [{ winner_id: ME }], history: [] });
  };
  const env = createEnv({ fetchImpl });
  clicks = fakeBidPages(env.w, 7);
  env.mem.autoBids = { b9: { mode: 'time', secs: 35 } };
  for (const f of env.WMX.features) await f.init?.();
  for (let i = 0; i < 30 && clicks.length < 2; i++) await sleep(500);
  assert.ok(clicks.length >= 2, 'surenchère adverse après ma mise, toujours sous 35 s : l\'extension remise une 2e fois');
  assert.ok(env.mem.autoBids.b9, 'et la règle reste active (une mise aussitôt dépassée n\'est pas un échec)');
  env.close();
});

test('page d\'une enchère : moyenne du marché et verdict sous « Mise actuelle » (une seule fois, mis à jour quand la mise change)', async () => {
  const id = '9d5a646b-6447-4245-ac06-c47abb5e144d';
  const auctionJson = { auction: { id, seller_id: 'other', card_id: 'c-x', base_amount: 10, current_bid: 33, status: 'active', snapshot_rarity: 'L', end_at: inMin(10), card: { wikipedia_title: 'Carte X', rarity: 'L' } } };
  const env = createEnv({ fetchImpl: async () => json(auctionJson) });
  const { w, WMX } = env;
  w.document.documentElement.classList.add('wmx-hide-desc', 'wmx-hide-stats'); // la balise <html> porte des classes de l'extension (réglages d'affichage) : ne doit rien empêcher
  w.history.pushState({}, '', '/marketplace/' + id);
  w.document.body.innerHTML = '<main><div class="box"><div class="flex"><span>Mise actuelle</span><span id="v">33</span></div><div>Meneur : X</div></div></main>';
  WMX.prices.get = () => ({ avg: 100, count: 5, last: 98 });
  WMX.prices.fresh = () => true;
  await WMX.features.find((x) => x.name === 'market').init();
  await sleep(700);
  const chip = w.document.querySelector('.wmx-dk');
  assert.ok(chip, 'une ligne moyenne + verdict est ajoutée');
  assert.match(chip.textContent, /Moy\. 100 W/); assert.match(chip.textContent, /-67 % · Bonne affaire/);
  assert.equal(w.document.querySelectorAll('.wmx-dk').length, 1, 'une seule');
  w.document.getElementById('v').textContent = '120'; // la mise monte en direct
  await sleep(700);
  assert.match(w.document.querySelector('.wmx-dk').textContent, /\+20 % · Trop cher/, 'le verdict suit la mise affichée');
  assert.equal(w.document.querySelectorAll('.wmx-dk').length, 1);
  env.close();
});

test('bulle des enchères : moyenne du marché et verdict à côté de la mise actuelle', async () => {
  const future = (m) => new Date(Date.now() + m * 60000).toISOString();
  const bid = { id: 'b1', status: 'active', card_id: 'c1', snapshot_rarity: 'C', card: { wikipedia_title: 'Carte B', rarity: 'C' }, end_at: future(30), base_amount: 5, current_bid: 60, current_bidder_id: 'x' };
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [bid], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  WMX.prices.get = () => ({ avg: 100, count: 5, last: 98 });
  WMX.prices.fresh = () => true;
  WMX.features.find((x) => x.name === 'auctions').init();
  await WMX.auctions.refresh();
  w.document.querySelector('.wmx-dial').click();
  await sleep(100);
  const mk = w.document.querySelector('.wmx-auc-mk');
  assert.ok(mk, 'la moyenne est affichée dans la bulle');
  assert.match(mk.textContent, /Moy\. 100 W/); assert.match(mk.textContent, /-40 % · Bonne affaire/);
  env.close();
});

test('notifications : une seule pile au même endroit (la dernière devant, compteur), au-dessus de la file d’attente, dépliée et en pause au survol', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  const q = (s) => [...w.document.querySelectorAll(s)];
  // File d'attente dans le coin (jsdom ne calcule pas la mise en page : on lui donne sa place)
  const chip = w.document.createElement('div');
  chip.className = 'wmx-qchip';
  let top = w.innerHeight - 60;
  chip.getBoundingClientRect = () => ({ top, left: w.innerWidth - 300, right: w.innerWidth - 18, bottom: w.innerHeight - 18, width: 282, height: w.innerHeight - 18 - top });
  w.document.body.append(chip);
  for (let i = 1; i <= 4; i++) WMX.toast(`Mise sur « Carte ${i} »…`, 900);
  await sleep(60);
  assert.equal(q('.wmx-notes').length, 1, 'une seule pile');
  const box = q('.wmx-notes')[0];
  assert.equal(box.style.bottom, '70px', 'posée juste au-dessus de la file d’attente');
  const front = q('.wmx-note.front');
  assert.equal(front.length, 1);
  assert.match(front[0].textContent, /Carte 4/, 'la plus récente devant');
  assert.equal(front[0].dataset.more, '+3', 'compteur des autres');
  assert.equal(q('.wmx-note.back').length, 3, 'les autres derrière (on n’en voit que le bord)');
  // On ouvre la file (elle grandit vers le haut) : la pile monte d'autant.
  top = w.innerHeight - 300;
  WMX.toast('Encore une.', 900);
  await sleep(60);
  assert.equal(box.style.bottom, '310px', 'la pile monte au-dessus de la file ouverte');
  // Survol : dépliée, rien ne disparaît pendant la lecture.
  box.dispatchEvent(new w.MouseEvent('mouseenter'));
  await sleep(1200);
  assert.ok(box.classList.contains('open'));
  assert.equal(q('.wmx-note.back').length, 0, 'dépliée : toutes lisibles');
  assert.equal(q('.wmx-note').length, 5, 'en pause au survol : aucune n’a disparu');
  box.dispatchEvent(new w.MouseEvent('mouseleave'));
  await sleep(2200);
  assert.equal(q('.wmx-note').length, 0, 'la souris partie, elles s’en vont');
  env.close();
});

test('notifications : temporaires avec anneau et disparition, alertes rouges persistantes avec croix, même clé = remplacement', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  const q = (s) => [...w.document.querySelectorAll(s)];
  WMX.toast('Enchère lancée.', 300);
  WMX.notify({ kind: 'alert', key: 'game-block', title: 'Vérification humaine demandée', text: 'Faites la vérification.' });
  await sleep(30);
  assert.equal(q('.wmx-note').length, 2);
  assert.ok(q('.wmx-note')[0].querySelector('.wmx-note-ring'), 'la temporaire a son anneau');
  assert.ok(!q('.wmx-note.alert')[0].querySelector('.wmx-note-ring'), 'l’alerte n’a pas d’anneau');
  assert.ok(q('.wmx-note.alert')[0].querySelector('.wmx-note-x'), 'l’alerte a sa croix');
  WMX.notify({ kind: 'alert', key: 'game-block', title: 'Limite du site atteinte', text: 'Pause.' });
  await sleep(30);
  assert.equal(q('.wmx-note.alert').length, 1, 'même clé : remplacée, pas empilée');
  assert.match(q('.wmx-note.alert')[0].textContent, /Limite du site/);
  await sleep(600);
  assert.equal(q('.wmx-note:not(.alert)').length, 0, 'la temporaire a disparu');
  assert.equal(q('.wmx-note.alert').length, 1, 'l’alerte reste');
  q('.wmx-note.alert .wmx-note-x')[0].click();
  await sleep(300);
  assert.equal(q('.wmx-note').length, 0, 'la croix ferme l’alerte');
  // Durée 0 (ex. avertissement « deux copies de l’extension ») : reste affichée au lieu de disparaître aussitôt.
  WMX.notify({ kind: 'warn', key: 'zero', ms: 0, title: 'Deux copies', text: 'Désactivez-en une.' });
  await sleep(400);
  assert.equal(q('.wmx-note.warn').length, 1, 'une durée 0 ne fait pas disparaître la notification');
  assert.ok(q('.wmx-note.warn')[0].querySelector('.wmx-note-x') && !q('.wmx-note.warn')[0].querySelector('.wmx-note-ring'), 'avec sa croix, sans anneau');
  env.close();
});

test('refus du jeu : vérification humaine, limite d\'automatisation ou refus simple, expliqués en clair', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { WMX } = env;
  assert.match(WMX.explainRefusal('POST /api/marketplace → 403 [« Vérification humaine requise »]').title, /vérifier que vous êtes humain/);
  const hv = WMX.explainRefusal('POST /api/marketplace → 403 [serveur Vercel · « {"error":"Vérification anti-bot requise.","code":"human_verification_required"} »]');
  assert.equal(hv.kind, 'human');
  assert.ok(!/[{}]|code|403|human_verification/.test(`${hv.title} ${hv.text} ${hv.short}`), 'aucun JSON, code ni numéro d’erreur dans le texte lu par la personne');
  assert.match(hv.hint, /human_verification_required/, 'le détail technique reste disponible (info-bulle)');
  const lim = WMX.explainRefusal('POST /api/marketplace → 403 [serveur x · « Trop de requêtes automatisées. L’automatisation n’est pas autorisée »]');
  assert.equal(lim.kind, 'limit');
  assert.match(lim.title, /trop vite/);
  assert.match(lim.hint, /Trop de requêtes automatisées/, 'le message du jeu reste en détail technique');
  const plain = WMX.explainRefusal('POST /api/marketplace → 403 [« Désolé, réessayez plus tard »]');
  assert.match(plain.text, /Le jeu dit : « Désolé, réessayez plus tard »/, 'un message simple du jeu est repris');
  assert.match(WMX.explainRefusal('POST /api/marketplace → 403').title, /refusé/);
  env.close();
});

test('toutes les notifications de problème : titre commun, texte sans code ni jargon, détail technique seulement en info-bulle', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  const q = (s) => [...w.document.querySelectorAll(s)];
  WMX.toast('Le bouton « Miser » n’est pas apparu : rien n’a été misé.', 6000, { kind: 'warn' });
  WMX.reportError('prix', 503, 'GET /api/cards/abc/sales');
  WMX.reportError('marché', 0);
  await sleep(50);
  const notes = q('.wmx-note.warn');
  assert.equal(notes.length, 3);
  for (const n of notes) {
    assert.match(n.querySelector('b').textContent, /Ça n’a pas marché/, 'un problème a toujours le même titre');
    assert.ok(!/\b(40\d|50\d|429|403|http|api|json|post|get)\b/i.test(n.querySelector('span').textContent), `texte lisible, sans code : « ${n.querySelector('span').textContent} »`);
  }
  const withHint = notes.find((n) => /serveur/.test(n.textContent));
  assert.match(withHint.title, /sales/, 'le détail technique est en info-bulle');
  env.close();
});

test('vérification humaine du jeu dans le cadre d’automatisation : montrée au centre de l’écran, puis l’extension reprend quand elle est faite', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  assert.equal(await WMX.askHumanCheck('work'), 'none', 'pas de cadre : rien à montrer');
  WMX.prepareCardSheets('work'); // crée le cadre (jsdom ne charge pas la page : on y met nous-mêmes la fenêtre de vérification du jeu)
  const frame = w.document.querySelector('iframe.wmx-work');
  const fd = frame.contentDocument;
  if (!fd.body) (fd.documentElement || fd.appendChild(fd.createElement('html'))).append(fd.createElement('body')); // jsdom : cadre vide sans <body>
  assert.equal(await WMX.askHumanCheck('work'), 'none', 'cadre sans vérification (le jeu n’a affiché qu’un message) : none');
  fd.body.textContent = 'Vérification rapide — cochez la case';
  const pending = WMX.askHumanCheck('work');
  await sleep(400);
  assert.ok(frame.classList.contains('wmx-on') && frame.classList.contains('wmx-human'), 'le cadre devient visible, en fenêtre');
  assert.match(w.document.querySelector('.wmx-note.alert').textContent, /Cochez la case/);
  fd.body.textContent = ''; // la personne a fait la vérification : la fenêtre du jeu disparaît
  assert.equal(await pending, 'done');
  assert.ok(!frame.classList.contains('wmx-on') && !frame.classList.contains('wmx-human'), 'le cadre est de nouveau caché');
  await sleep(300); // la notification joue sa sortie (180 ms) avant d'être retirée
  assert.equal(w.document.querySelector('.wmx-note.alert'), null, 'la notification disparaît');
  env.close();
});

test('notice du jeu (bandeau « trop de requêtes automatisées ») reprise en alerte rouge ; le texte d\'une carte ne déclenche rien', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { w } = env;
  const d = w.document;
  const card = d.createElement('div'); card.innerHTML = '<h3>Automatisation</h3><p>vérification humaine, trop de requêtes</p>'; d.body.append(card);
  await sleep(50);
  assert.equal(d.querySelectorAll('.wmx-note').length, 0, 'une carte n’est pas une notification du jeu');
  const t = d.createElement('div'); t.setAttribute('role', 'alert'); t.textContent = 'Trop de requêtes automatisées. L’automatisation n’est pas autorisée — voir le règlement.'; d.body.append(t);
  await sleep(50);
  const a = d.querySelector('.wmx-note.alert');
  assert.ok(a, 'alerte affichée');
  assert.match(a.textContent, /trop vite/);
  assert.match(a.title, /voir le règlement/, 'le texte exact du jeu est en info-bulle');
  assert.ok(a.querySelector('.wmx-note-x') && a.querySelector('.wmx-note-act'));
  env.close();
});

test('paquets : compte Pro repéré sur la page Paquets, stock maximum lu sur la page (« 4 / 20 »), heure exacte du prochain paquet mémorisée, estimation juste après un rechargement', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent; } });
  w.history.pushState({}, '', '/pulls');
  const page = w.document.createElement('main');
  page.innerHTML = '<h1>Ouvrir un paquet</h1><button>Ouvrir</button><div>4 / 20 paquets disponibles</div><p>Prochain dans 2:00</p><div>Pack PRO du jour</div><p>Déjà réclamé aujourd’hui (heure de ton appareil). Reviens demain !</p>';
  w.document.body.append(page);
  await WMX.features.find((x) => x.name === 'boosters').init();
  await sleep(1300);
  const seen = mem.packsSeen;
  assert.equal(seen.account, 'pro', 'compte Pro repéré (encadré « Pack PRO du jour »)');
  assert.equal(mem.packAccount.type, 'pro');
  assert.equal(seen.packs, 4);
  assert.ok(Math.abs(seen.nextAt - (Date.now() + 120_000)) < 3000, 'heure exacte du prochain paquet');
  assert.equal(seen.max, 20, 'maximum affiché par le jeu');
  assert.equal(w.document.querySelector('.wmx-fab-txt b').textContent, '4/20', 'la bulle reprend le maximum du jeu');
  assert.match(w.document.querySelector('.wmx-fab-txt').title, /Compte Pro : 1 paquet toutes les 3 min/);
  env.close();
  // Rechargement sur une autre page, 2 min 10 s plus tard : le paquet attendu est arrivé, le suivant arrive 3 min après (Pro).
  const env2 = createEnv({ fetchImpl: async () => json({}) });
  env2.mem.packsSeen = { ...seen, nextAt: Date.now() - 10_000, t: Date.now() - 130_000 };
  env2.mem.packAccount = { type: 'pro', t: Date.now() };
  env2.w.history.pushState({}, '', '/collection');
  await env2.WMX.features.find((x) => x.name === 'boosters').init();
  await sleep(1300);
  assert.equal(env2.w.document.querySelector('.wmx-fab-txt b').textContent, '~5/20');
  assert.match(env2.w.document.querySelector('.wmx-fab-txt').title, /Prochain paquet dans 2:(4\d|50)/, 'le suivant dans ~2 min 50 (3 min après le précédent)');
  env2.close();
});

test('marché : une moyenne de plus de 24 h reste affichée (icône « non à jour ») puis est relue ; à jour : icône ✓ et « chargée il y a … » au survol', async () => {
  const end = (m) => new Date(Date.now() + m * 60000).toISOString();
  const mk = (id, cardId, price, m) => ({ id, card_id: cardId, snapshot_rarity: 'L', base_amount: price, current_bid: null, end_at: end(m), card: { wikipedia_title: id, rarity: 'L' } });
  const list = [mk('vieux', 'k1', 900, 30), mk('frais', 'k2', 900, 5)];
  const asked = [];
  let release = null;
  const gate = new Promise((r) => { release = r; });
  const env = createEnv({ fetchImpl: async (u) => {
    const s = String(u);
    if (/\/(sales|price-history)/.test(s)) { const id = s.match(/cards\/([^/]+)\//)[1]; asked.push(id); await gate; return json({ summary: { L: { average: 1500, count: 8, latest: 1400 } } }); }
    return json({ auctions: list });
  } });
  const { w, mem, WMX } = env;
  const H = 3600000;
  mem.priceCache = { k1: { w: 2, t: Date.now() - 30 * H, s: { L: { average: 1000, count: 8, latest: 990 } } }, k2: { w: 2, t: Date.now() - 2 * H, s: { L: { average: 1000, count: 8, latest: 990 } } } };
  await WMX.prices.load();
  w.history.pushState({}, '', '/marketplace');
  w.document.body.innerHTML = list.map((a) => `<a class="card-frame block" href="/marketplace/${a.id}"><div>${a.id}</div></a>`).join('');
  for (const f of WMX.features) if (f.name === 'market') f.init();
  const chip = (id) => w.document.querySelector(`a[href$="/${id}"] .wmx-mk`);
  for (let i = 0; i < 40 && !(chip('vieux') && chip('frais') && !chip('vieux').classList.contains('wait')); i++) await sleep(150);
  await sleep(600);
  assert.match(chip('vieux').textContent, /Moy\. 1\s000 W/, 'l’ancienne moyenne reste affichée pendant l’actualisation');
  assert.ok(chip('vieux').querySelector('.wmx-age.loading, .wmx-age.stale'), 'icône « non à jour »');
  assert.match(chip('vieux').querySelector('.wmx-age').title, /non à jour depuis 1 jour/);
  assert.ok(chip('frais').querySelector('.wmx-age.fresh'), 'moyenne de 2 h : icône « à jour »');
  assert.match(chip('frais').querySelector('.wmx-age').title, /à jour · chargée il y a 2 h/);
  assert.deepEqual(asked, ['k1'], 'seule la moyenne de plus de 24 h est relue');
  release();
  for (let i = 0; i < 40 && !/1s500 W/.test(chip('vieux').textContent); i++) await sleep(150);
  assert.match(chip('vieux').textContent, /Moy\. 1\s500 W/, 'la nouvelle moyenne remplace l’ancienne');
  assert.ok(chip('vieux').querySelector('.wmx-age.fresh'), 'et passe « à jour »');
  env.close();
});

test('réglages : menu de gauche (une page par thème), brouillon gardé d’une page à l’autre, et entrée « WikiMasters+ » sous « Paramètres » du jeu', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  // Barre latérale du jeu (jsdom ne calcule pas les tailles : on donne une largeur à la barre)
  w.document.body.insertAdjacentHTML('afterbegin', '<nav id="side"><a href="/collection"><span><svg></svg></span>Collection</a><a href="/trades"><span><svg></svg></span>Échanges</a><a href="/settings"><span><svg></svg></span>Paramètres</a></nav>');
  w.document.getElementById('side').getBoundingClientRect = () => ({ width: 240, height: 600, top: 0, left: 0, right: 240, bottom: 600 });
  await WMX.features.find((f) => f.name === 'dashboard').init();
  const entry = w.document.querySelector('[data-wmx-nav="settings"]');
  assert.ok(entry, 'entrée ajoutée');
  assert.equal(entry.previousElementSibling.getAttribute('href'), '/settings', 'juste sous « Paramètres »');
  assert.match(entry.textContent, /WikiMasters\+/);
  entry.click();
  const modal = w.document.querySelector('.wmx-modal--nav');
  assert.ok(modal, 'les paramètres s’ouvrent');
  const navBtns = [...modal.querySelectorAll('.wmx-set-navbtn')];
  assert.deepEqual(navBtns.map((b) => b.querySelector('b').textContent), ['Paquets', 'Enchères', 'Vente', 'Moyennes', 'Aspect des cartes', 'Journal et données']);
  const titles = () => [...modal.querySelectorAll('.wmx-sec h3')].map((h) => h.textContent);
  assert.deepEqual(titles(), ['Révélation', 'Ouverture des paquets', 'Ouverture automatique'], 'une seule page à la fois');
  // Un réglage changé sur une page reste en brouillon quand on passe à une autre.
  const sw = [...modal.querySelectorAll('.wmx-setrow')].find((r) => /Ouvrir quand le stock est plein/.test(r.textContent)).querySelector('.wmx-switch');
  const before = sw.getAttribute('aria-checked');
  sw.click();
  navBtns[2].click();
  assert.deepEqual(titles(), ['Enchère rapide', 'Assistant de vente']);
  assert.equal(modal.querySelector('.wmx-set-navbtn[aria-current="page"] b').textContent, 'Vente');
  [...modal.querySelectorAll('.wmx-set-navbtn')][0].click();
  assert.notEqual([...modal.querySelectorAll('.wmx-setrow')].find((r) => /Ouvrir quand le stock est plein/.test(r.textContent)).querySelector('.wmx-switch').getAttribute('aria-checked'), before, 'le brouillon est gardé');
  [...modal.querySelectorAll('footer .wmx-btn')].find((b) => b.textContent === 'Appliquer').click();
  await sleep(50);
  assert.equal(String(WMX.settings.fullStockOpen), before === 'true' ? 'false' : 'true', 'appliqué');
  // Ouvrir directement sur une partie : la bonne page est affichée.
  WMX.openSettings('Mises automatiques');
  assert.ok([...w.document.querySelectorAll('.wmx-modal--nav .wmx-sec h3')].some((h) => h.textContent === 'Mises automatiques'));
  env.close();
});

test('prix du Marché : les cartes à l’écran passent devant les autres demandes, dans l’ordre de la page ; une moyenne chargée dans un autre onglet vaut aussitôt', async () => {
  const asked = [];
  const env = createEnv({ fetchImpl: async (u) => {
    const m = String(u).match(/\/cards\/([^/]+)\/(?:sales|price-history)/);
    if (m) { asked.push(m[1]); await sleep(30); return json({ summary: { UR: { average: 50, count: 4, latest: 48 } } }); }
    return json({});
  } });
  const { WMX } = env;
  await WMX.prices.load();
  // La bulle des enchères demande trois moyennes (ordre de fin d'enchère)…
  WMX.prices.keepFresh('bulle1', 1000); WMX.prices.keepFresh('bulle2', 2000); WMX.prices.keepFresh('bulle3', 3000);
  await sleep(200);
  // …puis l'utilisateur regarde le Marché : deux cartes à l'écran (plus haute d'abord), et bulle3, déjà en file, apparaît aussi à l'écran.
  WMX.prices.keepFresh('marche-bas', 900, { front: true });
  WMX.prices.keepFresh('marche-haut', 100, { front: true });
  await sleep(200);
  WMX.prices.keepFresh('bulle3', 1500, { front: true });
  for (let i = 0; i < 80 && asked.length < 5; i++) await sleep(100);
  assert.equal(asked[0], 'bulle1', 'la première demande était déjà partie');
  assert.deepEqual(asked.slice(1, 4), ['bulle3', 'marche-haut', 'marche-bas'], `cartes à l’écran d’abord (celle regardée en dernier en tête), du haut vers le bas : ${asked}`);
  assert.equal(asked[4], 'bulle2', 'les autres demandes ensuite');
  // Un autre onglet a chargé une moyenne : elle est connue ici sans nouvelle requête, et l'affichage est prévenu.
  let told = 0;
  WMX.prices.onProgress(() => { told += 1; });
  env.fireStorage({ priceCache: { newValue: { autreOnglet: { w: 2, t: Date.now(), s: { SR: { average: 42, count: 3, latest: 40 } } } } } });
  assert.equal(WMX.prices.get('autreOnglet', 'SR')?.avg, 42);
  assert.ok(told >= 1, 'les pages se repeignent');
  assert.ok(!asked.includes('autreOnglet'));
  await sleep(1700); // écriture du cache
  env.close();
});

test('tableau de bord : courbe de la collection estimée jour par jour (date d’obtention des cartes, prix actuel), survol avec le détail du jour', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
  const items = [
    { card_id: 'a', title: 'A', rarity: 'L', count: 1, at: day(20), tags: [] },
    { card_id: 'b', title: 'B', rarity: 'L', count: 2, at: day(5), tags: [] },
    { card_id: 'c', title: 'C', rarity: 'L', count: 1, at: day(0), tags: [] },
  ];
  WMX.inventory.items = () => items;
  WMX.inventory.ensure = async () => {};
  WMX.inventory.price = (it) => ({ a: { avg: 1000 }, b: { avg: 100 }, c: { avg: 50 } }[it.card_id]);
  WMX.inventory.totals = () => ({ value: 1250, total: 3, loaded: 3, priced: 3, byR: { L: 1250 } });
  await WMX.dashboard.show('collection');
  await sleep(100);
  const box = w.document.querySelector('.wmx-vbox');
  assert.ok(box, 'bloc de la valeur');
  [...box.querySelectorAll('.wmx-seg-btn')].find((b) => b.textContent === '30 jours').click();
  await sleep(100);
  const box2 = w.document.querySelector('.wmx-vbox');
  assert.ok(box2.querySelector('.wmx-vchart .line.est'), 'estimation en pointillés');
  assert.match(box2.textContent, /Cartes obtenues sur la période\s*4 · ≈ 1\s?250 W/);
  const hits = [...box2.querySelectorAll('.wmx-vchart .hit')];
  assert.equal(hits.length, 30, 'un repère par jour');
  hits[hits.length - 6].dispatchEvent(new w.MouseEvent('mousemove', { bubbles: true, clientX: 30, clientY: 30 })); // il y a 5 jours
  const tip = w.document.querySelector('.wmx-lg-tip');
  assert.ok(!tip.hidden);
  assert.match(tip.textContent, /≈ 1\s?200 W/, 'A (1 000) + 2 × B (100) ce jour-là');
  assert.match(tip.textContent, /2 cartes obtenues ce jour-là · ≈ 200 W/);
  env.close();
});

test('tableau de bord : Plus-values ouvert par défaut et en premier ; Collection : valeur par rareté en anneau avec légende (valeur et part)', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  WMX.inventory.ensure = async () => {};
  WMX.inventory.totals = () => ({ value: 1000, total: 4, loaded: 4, priced: 4, byR: { L: 600, SR: 300, C: 100 } });
  await WMX.dashboard.open();
  await sleep(150);
  const tabs = [...w.document.querySelectorAll('.wmx-dash-tabs button')].map((b) => b.textContent.trim()).filter(Boolean);
  assert.equal(tabs[0], 'Plus-values', 'Plus-values en premier');
  assert.ok(!w.document.querySelector('.wmx-rdonut'), 'onglet Plus-values ouvert, pas la collection');
  await WMX.dashboard.show('collection');
  await sleep(150);
  const donut = w.document.querySelector('.wmx-rdonut');
  assert.ok(donut, 'anneau affiché');
  assert.ok(!w.document.querySelector('.wmx-stackbar'), 'plus de barre empilée');
  const segs = [...donut.querySelectorAll('.seg')];
  assert.deepEqual(segs.map((s) => s.dataset.r), ['L', 'SR', 'C'], 'une part par rareté qui a de la valeur');
  assert.match(donut.textContent, /1\s?000 W/, 'total au centre');
  const rows = [...w.document.querySelectorAll('.wmx-rdonut-row')];
  assert.equal(rows.length, WMX.RARITIES.length, 'toutes les raretés dans la légende');
  const L = rows.find((r) => r.dataset.r === 'L');
  assert.match(L.textContent, /Légendaire/);
  assert.match(L.textContent, /60 %/);
  assert.match(L.textContent, /600 W/);
  assert.ok(rows.find((r) => r.dataset.r === 'UR').classList.contains('zero'), 'rareté sans valeur grisée');
  L.dispatchEvent(new w.MouseEvent('mouseover', { bubbles: true }));
  assert.ok(segs[0].classList.contains('on') && !segs[1].classList.contains('on'), 'survol : la part ressort');
  env.close();
});

test('réglages : « Limiter les remises en vente » (4 par défaut) ; le nombre n’est affiché que si la limite est activée, et il est enregistré', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  WMX.openSettings('Assistant de vente');
  const row = (label) => [...w.document.querySelectorAll('.wmx-setrow')].find((r) => r.querySelector('strong')?.textContent === label);
  const sw = row('Limiter les remises en vente').querySelector('.wmx-switch');
  const nb = row('Mises en vente par carte (sur 24 h)');
  assert.equal(sw.getAttribute('aria-checked'), 'true', 'activée par défaut (comportement d’avant : 4 par 24 h)');
  assert.equal(nb.hidden, false);
  assert.equal(nb.querySelector('input').value, '4');
  const input = nb.querySelector('input');
  input.value = '7'; input.dispatchEvent(new w.Event('change'));
  sw.click();
  assert.equal(nb.hidden, true, 'limite désactivée : le nombre est masqué');
  sw.click();
  assert.equal(nb.hidden, false, 'réactivée : il revient');
  input.value = '999'; input.dispatchEvent(new w.Event('change'));
  assert.equal(input.value, '50', 'borné à 50');
  input.value = '7'; input.dispatchEvent(new w.Event('change'));
  [...w.document.querySelectorAll('.wmx-modal footer .wmx-btn')].find((b) => b.textContent === 'Appliquer').click();
  await sleep(300);
  assert.equal(WMX.settings.autoSellRelistLimit, true);
  assert.equal(WMX.settings.autoSellRelistMax, 7);
  WMX.openSettings('Assistant de vente');
  row('Limiter les remises en vente').querySelector('.wmx-switch').click();
  [...w.document.querySelectorAll('.wmx-modal footer .wmx-btn')].find((b) => b.textContent === 'Appliquer').click();
  await sleep(300);
  assert.equal(WMX.settings.autoSellRelistLimit, false, 'sans limite');
  WMX.openSettings('Assistant de vente');
  assert.equal(row('Mises en vente par carte (sur 24 h)').hidden, true, 'rouvert : toujours masqué');
  env.close();
});

test('profil d’un autre joueur : moyenne sur chaque carte de sa collection, valeur des cartes affichées, « vous l’avez » au survol', async () => {
  const env = createEnv({ fetchImpl: async (u) => (/\/(sales|price-history)/.test(String(u)) ? json({ summary: { L: { average: 2500, count: 4, latest: 2400 }, C: { average: 3, count: 9, latest: 3 } } }) : json({})) });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/profile/Atsuya');
  const tile = (title, r) => `<div class="relative"><div class="relative rounded-2xl overflow-hidden"><div class="absolute top-2 left-2">${r}</div><h3>${title}</h3></div></div>`;
  w.document.body.innerHTML = `<main><input placeholder="Rechercher par titre ou catégorie..."><div class="flex flex-wrap justify-center">${tile('Thomas Pesquet', 'L')}${tile('Planète', 'C')}${tile('Inconnue', 'C')}</div></main>`;
  for (const f of WMX.features) if (f.name === 'profile-prices') f.init();
  w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/profile/Atsuya/collection?page=0&sort=rarity', method: 'GET', status: 200, data: { collection: [
    { card_id: 'k1', count: 2, owned_by_viewer: false, card: { id: 'k1', wikipedia_title: 'Thomas Pesquet', rarity: 'legendaire' } },
    { card_id: 'k2', count: 1, owned_by_viewer: true, card: { id: 'k2', wikipedia_title: 'Planète', rarity: 'commun' } },
  ] } } }));
  const chip = (t) => [...w.document.querySelectorAll('main h3')].find((h) => h.textContent === t).closest('.rounded-2xl').querySelector('.wmx-nt-price');
  for (let i = 0; i < 80 && !(/2\s500/.test(chip('Thomas Pesquet')?.textContent || '') && /3 W/.test(chip('Planète')?.textContent || '')); i++) await sleep(150);
  assert.match(chip('Thomas Pesquet').textContent, /Moy\. 2\s500 W/, 'moyenne sur la carte d’un autre joueur');
  assert.match(chip('Planète').textContent, /Moy\. 3 W/);
  assert.equal(chip('Inconnue'), null, 'carte non reconnue : pas de pastille');
  assert.match(chip('Planète').title, /Vous avez aussi cette carte/);
  assert.match(chip('Thomas Pesquet').title, /2 exemplaires chez ce joueur/);
  await sleep(300);
  assert.ok(!w.document.querySelector('.wmx-pp-bar'), 'plus de ligne « Valeur des cartes affichées »');
  env.close();
});

test('prix : la page affichée passe avant tout (puis les tâches de fond, puis la page quittée), et une moyenne de plus de 24 h est relue', async () => {
  const asked = [];
  let release = null;
  const gate = new Promise((r) => { release = r; });
  const env = createEnv({ fetchImpl: async (u) => {
    const id = String(u).match(/cards\/([^/]+)\//)?.[1];
    asked.push(id);
    if (id === 'x0') await gate; // la première requête occupe l'ouvrier pendant qu'on remplit la file
    return json({ summary: { C: { average: 5, count: 3, latest: 5 } } });
  } });
  const { w, mem, WMX } = env;
  mem.priceCache = { vieux: { w: 2, t: Date.now() - 30 * 3600000, s: { C: { average: 1, count: 1, latest: 1 } } }, recent: { w: 2, t: Date.now() - 3600000, s: { C: { average: 1, count: 1, latest: 1 } } } };
  await WMX.prices.load();
  w.history.pushState({}, '', '/marketplace');
  WMX.prices.fetchOne('x0');
  await sleep(50);
  WMX.prices.keepFresh('fond', 0); // bulle des enchères, mise automatique… (pas à l'écran)
  WMX.prices.keepFresh('marche', 0, { front: true }); // carte du Marché
  WMX.prices.keepFresh('recent', 0, { front: true }); // moyenne d'il y a 1 h : rien à relire
  await sleep(250);
  w.history.pushState({}, '', '/trades'); // l'utilisateur passe sur les échanges
  WMX.prices.keepFresh('echange', 0, { front: true });
  WMX.prices.keepFresh('vieux', 1, { front: true }); // moyenne de 30 h : relue
  await sleep(250);
  release();
  for (let i = 0; i < 60 && asked.length < 5; i++) await sleep(150);
  assert.deepEqual(asked.slice(), ['x0', 'echange', 'vieux', 'fond', 'marche'], 'page affichée, puis fond, puis page quittée ; la moyenne récente n’est pas redemandée');
  env.close();
});

test('« Toutes les cartes » : moyenne et icône de fraîcheur sur chaque carte visible, « vous l’avez » d’après la liste du jeu', async () => {
  const env = createEnv({ fetchImpl: async (u) => (/\/(sales|price-history)/.test(String(u)) ? json({ summary: { L: { average: 4200, count: 4, latest: 4000 } } }) : json({})) });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/global-collection');
  const tile = (title, r) => `<div class="relative"><div class="relative rounded-2xl overflow-hidden"><div class="absolute top-2 left-2">${r}</div><h3>${title}</h3></div></div>`;
  w.document.body.innerHTML = `<main><div class="flex flex-wrap justify-center">${tile('1984 (roman)', 'L')}${tile('.xxx', 'L')}</div></main>`;
  for (const f of WMX.features) if (f.name === 'profile-prices') f.init();
  w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/cards?page=0&sort=rarity', method: 'GET', status: 200, data: {
    ownedCardIds: ['g2'],
    cards: [{ id: 'g1', wikipedia_title: '1984 (roman)', rarity: 'legendaire' }, { id: 'g2', wikipedia_title: '.xxx', rarity: 'legendaire' }],
  } } }));
  const chip = (t) => [...w.document.querySelectorAll('main h3')].find((h) => h.textContent === t).closest('.rounded-2xl').querySelector('.wmx-nt-price');
  for (let i = 0; i < 80 && !(/4\s200/.test(chip('1984 (roman)')?.textContent || '') && /4\s200/.test(chip('.xxx')?.textContent || '')); i++) await sleep(150);
  assert.match(chip('1984 (roman)').textContent, /^Moy\. 4\s200 W ✓$/, 'moyenne et icône « à jour »');
  assert.match(chip('.xxx').title, /Vous avez aussi cette carte/);
  assert.match(chip('1984 (roman)').title, /Vous n’avez pas cette carte/);
  assert.ok(!w.document.querySelector('.wmx-pp-bar'), 'plus de ligne « Valeur des cartes affichées »');
  env.close();
});

test('rattrapage : une réponse du jeu arrivée AVANT le démarrage d’une fonction lui est renvoyée (pages chargées directement)', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  const res = (body) => { const r = json(body); r.clone = () => r; return r; };
  w.fetch = async (u) => (String(u).includes('/api/cards') ? res({ cards: [{ id: 'g1', wikipedia_title: 'X', rarity: 'L' }] }) : res({ error: 'non' }));
  w.eval(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src/page-hook.js'), 'utf8'));
  await w.fetch('/api/cards?page=0'); // le jeu lit sa page avant que la fonction n'écoute
  await sleep(50);
  const seen = [];
  WMX.onApi(({ path, data }) => seen.push([path, data?.cards?.length]));
  w.dispatchEvent(new w.CustomEvent('wmx:replay'));
  await sleep(50);
  assert.deepEqual(seen, [['/api/cards', 1]], 'la réponse lui est renvoyée au démarrage');
  w.dispatchEvent(new w.CustomEvent('wmx:replay'));
  await sleep(50);
  assert.equal(seen.length, 2, 'renvoyée à chaque démarrage (les fonctions ignorent les doublons)');
  env.close();
});

test('« Toutes les cartes » chargée directement (page déjà rendue, aucune requête du jeu) : l’extension lit elle-même la première page', async () => {
  const asked = [];
  const env = createEnv({ fetchImpl: async (u) => {
    const s = String(u); asked.push(s.replace(/^https?:\/\/[^/]+/, ''));
    if (s.includes('/api/cards')) return json({ ownedCardIds: [], cards: [{ id: 'g1', wikipedia_title: '1984 (roman)', rarity: 'legendaire' }] });
    return json({ summary: { L: { average: 4200, count: 4, latest: 4000 } } });
  } });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/global-collection');
  w.document.body.innerHTML = '<main><div class="flex flex-wrap"><div class="relative"><div class="relative rounded-2xl"><div class="absolute top-2 left-2">L</div><h3>1984 (roman)</h3></div></div></div></main>';
  for (const f of WMX.features) if (f.name === 'profile-prices') f.init();
  const chip = () => w.document.querySelector('main .wmx-nt-price');
  for (let i = 0; i < 80 && !/4\s200/.test(chip()?.textContent || ''); i++) await sleep(150);
  assert.ok(asked.some((u) => u.startsWith('/api/cards?page=0&sort=rarity')), 'première page lue par l’extension');
  assert.match(chip().textContent, /^Moy\. 4\s200 W ✓$/);
  env.close();
});


test('paquets : « Tout ouvrir » ne reste plus figé sur une erreur du jeu (502 : nouvel essai) ; « Passer » arrête l’ouverture, garde les paquets restants et montre aussitôt les cartes tirées', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent; } });
  w.history.pushState({}, '', '/pulls');
  let stock = 15;
  let calls = 0;
  const page = w.document.createElement('main');
  page.innerHTML = '<h1>Ouvrir un paquet</h1><button id="open">Ouvrir</button><div id="cnt"></div>';
  w.document.body.append(page);
  const paint = () => { w.document.getElementById('cnt').textContent = `${stock} / 20 paquets disponibles`; };
  paint();
  const api = (detail) => w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/packs/open', method: 'POST', ...detail } }));
  w.document.getElementById('open').addEventListener('click', () => {
    calls += 1;
    const n = calls;
    w.dispatchEvent(new w.CustomEvent('wmx:start', { detail: { url: '/api/packs/open' } }));
    setTimeout(() => {
      if (n === 3) return api({ status: 502, data: null }); // le serveur du jeu tombe une fois (page d'erreur, sans JSON)
      stock -= 1; paint();
      api({ status: 200, data: { cards: Array.from({ length: 5 }, (_, i) => ({ id: `p${n}-${i}`, wikipedia_title: `Carte ${n}-${i}`, rarity: 'commun' })) } });
    }, 40);
  });
  await WMX.features.find((x) => x.name === 'boosters').init();
  WMX.settings.speed = 'instant';
  WMX.settings.openParallel = false; // ces essais pilotent la page Paquets elle-même (ouverture en parallèle : page invisible)
  WMX.settings.images = false;
  [...w.document.querySelectorAll('button')].find((b) => b.textContent === 'Tout ouvrir').click();
  for (let i = 0; i < 100 && stock > 11; i++) await sleep(100);
  assert.equal(stock, 11, '4 paquets ouverts malgré l’erreur 502 (nouvel essai)');
  const overlay = w.document.querySelector('.wmx-overlay');
  const skip = [...overlay.querySelectorAll('button')].find((b) => b.textContent === 'Passer');
  skip.click();
  for (let i = 0; i < 50 && !overlay.querySelector('.wmx-tile.flip'); i++) await sleep(100);
  const opened = 15 - stock;
  assert.ok(opened >= 4 && opened <= 5, `arrêt aussitôt (au plus le paquet déjà demandé) : ${opened}`);
  await sleep(1500);
  assert.equal(15 - stock, opened, 'plus aucun paquet ouvert après « Passer »');
  assert.equal(overlay.querySelectorAll('.wmx-tile.flip').length, opened * 5, 'toutes les cartes tirées sont révélées d’un coup');
  assert.match(overlay.querySelector('.wmx-remaining').textContent, new RegExp(`Ouverture arrêtée : ${15 - opened} paquets gardés pour plus tard`));
  assert.ok(!overlay.querySelector('.wmx-actions button[disabled]'), '« Continuer » disponible');
  env.close();
});

test('paquets : une ouverture restée sans réponse du jeu est signalée puis relancée (plus d’attente muette de 3 min)', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent; } });
  w.history.pushState({}, '', '/pulls');
  let stock = 3;
  let calls = 0;
  const page = w.document.createElement('main');
  page.innerHTML = '<h1>Ouvrir un paquet</h1><button id="open">Ouvrir</button><div id="cnt"></div>';
  w.document.body.append(page);
  const paint = () => { w.document.getElementById('cnt').textContent = `${stock} / 20 paquets disponibles`; };
  paint();
  w.document.getElementById('open').addEventListener('click', () => {
    calls += 1;
    const n = calls;
    w.dispatchEvent(new w.CustomEvent('wmx:start', { detail: { url: '/api/packs/open' } }));
    if (n === 2) return; // cette demande ne reçoit jamais de réponse
    setTimeout(() => {
      stock -= 1; paint();
      w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/packs/open', method: 'POST', status: 200, data: { cards: Array.from({ length: 5 }, (_, i) => ({ id: `q${n}-${i}`, wikipedia_title: `Q ${n}-${i}`, rarity: 'commun' })) } } }));
    }, 40);
  });
  await WMX.features.find((x) => x.name === 'boosters').init();
  WMX.settings.speed = 'instant';
  WMX.settings.openParallel = false; // idem : la page Paquets elle-même
  WMX.settings.images = false;
  WMX.packNoAnswerMs = 1500;
  [...w.document.querySelectorAll('button')].find((b) => b.textContent === 'Tout ouvrir').click();
  for (let i = 0; i < 100 && !w.document.querySelector('.wmx-tile.flip'); i++) await sleep(100);
  assert.equal(stock, 0, 'les 3 paquets sont ouverts : la demande perdue a été relancée');
  assert.equal(calls, 4);
  assert.equal(w.document.querySelectorAll('.wmx-tile.flip').length, 15);
  env.close();
});

test('verrou entre onglets WMX.lock : sans Web Locks, exécuté comme si le verrou était obtenu ; avec Web Locks (Chrome), appel direct de navigator.locks', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  assert.equal(await WMX.lock('a', async (l) => (l ? 'ok' : 'refusé')), 'ok', 'sans Web Locks (jsdom) : la fonction reçoit un verrou');
  assert.equal(await WMX.lock('a', { ifAvailable: true }, async (l) => (l ? 'ok' : 'refusé')), 'ok', 'ifAvailable aussi (la remise de l’étiquette de vente tourne)');
  const calls = [];
  Object.defineProperty(w.navigator, 'locks', { configurable: true, value: { request: (name, opts, fn) => { calls.push([name, JSON.stringify(opts)]); return Promise.resolve(fn({ name })); } } });
  assert.equal(await WMX.lock('b', async () => 7), 7);
  assert.equal(await WMX.lock('c', { steal: true }, async () => 8), 8);
  assert.deepEqual(calls, [['b', '{}'], ['c', '{"steal":true}']], 'Chrome : navigator.locks.request appelé tel quel (pas le détour de Firefox)');
  env.close();
});

test('moyenne du marché : historique des prix (moyenne de la semaine) ; refusé (compte gratuit…) : moyenne des dernières ventes, sans pause ; freinage du jeu : pause', async () => {
  const res = (body, status = 200) => { const r = json(body, status); r.clone = () => r; return r; };
  const now = new Date().toISOString();
  let mode = 'history';
  const asked = [];
  const env = createEnv({ fetchImpl: async (u) => {
    const s = String(u);
    if (/price-history/.test(s)) { asked.push('history'); return mode === 'history' ? res({ by_rarity: { legendaire: { weekly: [{ start: now.slice(0, 10), avg: 4321, count: 3 }] } } }) : res({ error: 'Réservé aux membres Pro' }, 403); }
    if (/\/sales/.test(s)) { asked.push('sales'); return res({ recent: [{ final_price: 5000, settled_at: now, rarity: 'legendaire' }, { final_price: 4000, settled_at: now, rarity: 'legendaire' }, { final_price: 600, settled_at: now, rarity: 'UR' }] }); }
    return res({});
  } });
  const { WMX } = env;
  await WMX.prices.load();
  WMX.prices.keepFresh('k1', 0, { front: true });
  for (let i = 0; i < 60 && !WMX.prices.get('k1', 'L'); i++) await sleep(100);
  assert.equal(WMX.prices.get('k1', 'L')?.avg, 4321, 'moyenne de la semaine (historique des prix)');
  mode = 'refused';
  WMX.prices.keepFresh('k2', 0, { front: true });
  for (let i = 0; i < 60 && !WMX.prices.get('k2', 'L'); i++) await sleep(100);
  assert.equal(WMX.prices.get('k2', 'L')?.avg, 4500, 'refusé : moyenne des dernières ventes de la semaine');
  assert.equal(WMX.prices.get('k2', 'UR')?.avg, 600);
  assert.ok(WMX.prices.state().wait === 0, 'un refus n’est pas un freinage : aucune pause');
  WMX.prices.keepFresh('k3', 0, { front: true });
  for (let i = 0; i < 60 && !WMX.prices.get('k3', 'L'); i++) await sleep(100);
  assert.equal(asked.filter((x) => x === 'history').length, 2, 'ensuite, plus d’essai sur l’historique pendant la session');
  env.close();
});

test('mon profil (ma vitrine, GET /api/showcase) : moyenne sur chaque carte et valeur des cartes affichées', async () => {
  const env = createEnv({ fetchImpl: async (u) => (/\/(sales|price-history)/.test(String(u)) ? json({ by_rarity: { L: { weekly: [{ start: new Date().toISOString().slice(0, 10), avg: 1615, count: 51 }] } } }) : json({})) });
  const { w, WMX } = env;
  w.history.pushState({}, '', '/profile');
  const tile = (title, r) => `<div class="relative"><div class="relative rounded-2xl overflow-hidden"><div class="absolute top-2 left-2">${r}</div><h3>${title}</h3></div></div>`;
  w.document.body.innerHTML = `<main><div class="flex flex-wrap justify-center">${tile('Pologne', 'L')}</div></main>`;
  for (const f of WMX.features) if (f.name === 'profile-prices') f.init();
  w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/showcase', method: 'GET', status: 200, data: { showcase: [{ id: 's1', snapshot_rarity: 'L', card: { id: 'p1', wikipedia_title: 'Pologne', rarity: 'L' } }], galleries: [] } } }));
  const chip = () => w.document.querySelector('main h3').closest('.rounded-2xl').querySelector('.wmx-nt-price');
  for (let i = 0; i < 80 && !/1\s615/.test(chip()?.textContent || ''); i++) await sleep(150);
  assert.match(chip().textContent, /Moy\. 1\s615 W/, 'moyenne de la semaine sur ma carte');
  assert.doesNotMatch(chip().title, /chez ce joueur|Vous n’avez pas/);
  assert.ok(!w.document.querySelector('.wmx-pp-bar'), 'mon profil : plus de ligne « Valeur des cartes affichées »');
  env.close();
});

test('garde-fou prix : rareté absente de l’historique → dernière moyenne connue gardée ; SR/UR/L sans aucune moyenne → jamais d’enchère rapide au prix par défaut', async () => {
  const env = createEnv({ fetchImpl: async (u) => (/price-history/.test(String(u)) ? json({ by_rarity: { UR: { weekly: [{ start: new Date().toISOString().slice(0, 10), avg: 900, count: 2 }] } } }) : json({})) });
  const { WMX } = env;
  env.mem.priceCache = { rose: { t: Date.now() - 40 * 3600000, s: { L: { average: 5170, count: 3, latest: 5000 } } } }; // ancienne moyenne (avant la mise à jour du marché)
  await WMX.prices.load();
  await WMX.prices.fetchOne('rose');
  assert.equal(WMX.prices.get('rose', 'UR')?.avg, 900, 'moyenne de la semaine');
  assert.equal(WMX.prices.get('rose', 'L')?.avg, 5170, 'L absente de l’historique : dernière moyenne connue gardée (pas « Sans vente »)');
  await WMX.prices.fetchOne('neuve');
  assert.equal(WMX.prices.get('neuve', 'L'), null);
  assert.match(WMX.quick.hint({ card_id: 'neuve', rarity: 'L' }), /Aucune vente connue .* pas d’enchère rapide au prix par défaut/, 'légendaire sans moyenne : pas de prix par défaut');
  assert.match(WMX.quick.hint({ card_id: 'neuve', rarity: 'C' }), /10 W .*aucune vente/, 'commune : prix par défaut (inchangé)');
  env.close();
});

/** Fausse page « Succès » du jeu : un bouton « Réclamer » par succès à réclamer ; « Réclamation... » pendant la demande, puis il disparaît (ou revient si le jeu refuse). */
function achievementsPage(w, defs, { refuse = new Set() } = {}) {
  w.history.pushState({}, '', '/achievements');
  w.document.body.innerHTML = `<main><div class="flex-1 p-4"><div><h1>Succès</h1><p>35 / 51 débloqués</p></div><div id="grid"></div></div></main>`;
  const grid = w.document.querySelector('#grid');
  const claimed = [];
  claimed.clicks = 0;
  for (const d of defs) {
    const card = w.document.createElement('div');
    card.innerHTML = `<div><h3>${d.title}</h3><p>desc</p><p>+${d.reward} wikibidous</p></div>`;
    grid.append(card);
    if (!d.claim) continue;
    const b = w.document.createElement('button');
    b.type = 'button'; b.textContent = 'Réclamer';
    b.addEventListener('click', () => {
      claimed.clicks += 1;
      b.textContent = 'Réclamation...'; b.disabled = true;
      setTimeout(() => { if (refuse.has(d.title)) { b.textContent = 'Réclamer'; b.disabled = false; } else { b.remove(); claimed.push(d.title); } }, 250);
    });
    card.firstChild.append(b);
  }
  return claimed;
}

test('succès : bandeau « Tout réclamer » — compte les récompenses, les réclame une à une, annonce le total ; rien à réclamer : pas de bandeau', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  const claimed = achievementsPage(w, [
    { title: 'Stockeur', reward: 500, claim: true }, { title: 'Wiki Légende', reward: 1000, claim: true }, { title: 'Débutant', reward: 10 }, { title: 'Day trader', reward: 150, claim: true },
  ]);
  for (const f of WMX.features) if (f.name === 'achievements') f.init();
  await sleep(400);
  const banner = () => w.document.querySelector('.wmx-ach');
  assert.ok(banner(), 'bandeau affiché');
  assert.match(banner().textContent, /3 succès à réclamer/);
  assert.match(banner().textContent, /\+1\s650 wikibidous/, 'total des récompenses');
  assert.equal(banner().querySelector('.wmx-ach-go').textContent, 'Tout réclamer (3)');
  assert.equal(banner().parentElement.className, 'flex-1 p-4', 'en haut du contenu de la page');
  banner().querySelector('.wmx-ach-go').click();
  await sleep(500);
  assert.match(banner().textContent, /Réclamation en cours… \d\/3/, 'progression');
  for (let i = 0; i < 80 && claimed.length < 3; i++) await sleep(100);
  assert.deepEqual([...claimed], ['Stockeur', 'Wiki Légende', 'Day trader'], 'réclamés dans l’ordre de la page, un à la fois');
  for (let i = 0; i < 30 && !banner().classList.contains('is-ok'); i++) await sleep(100);
  assert.match(banner().textContent, /3 succès réclamés/);
  assert.match(banner().textContent, /\+1\s650 wikibidous/);
  assert.ok(banner().classList.contains('is-ok'));
  assert.equal([...w.document.querySelectorAll('main button')].filter((x) => !x.closest('.wmx-ach')).length, 0, 'plus aucun bouton du jeu');
  env.close();
});

test('succès : un seul succès à réclamer — le bandeau le propose quand même ; refusé deux fois de suite : arrêt avec un message, jamais de boucle', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  achievementsPage(w, [{ title: 'Stockeur', reward: 500, claim: true }]);
  for (const f of WMX.features) if (f.name === 'achievements') f.init();
  await sleep(400);
  const banner = () => w.document.querySelector('.wmx-ach');
  assert.match(banner().textContent, /1 succès à réclamer/);
  assert.match(banner().textContent, /Stockeur/);
  assert.equal(banner().querySelector('.wmx-ach-go').textContent, 'Réclamer le succès');
  env.close();

  const env2 = createEnv({ fetchImpl: async () => json({}) });
  const refuse = new Set(['A', 'B', 'C']);
  const claimed = achievementsPage(env2.w, [{ title: 'A', reward: 5, claim: true }, { title: 'B', reward: 5, claim: true }, { title: 'C', reward: 5, claim: true }], { refuse });
  for (const f of env2.WMX.features) if (f.name === 'achievements') f.init();
  await sleep(400);
  env2.w.document.querySelector('.wmx-ach-go').click();
  for (let i = 0; i < 100 && !env2.w.document.querySelector('.wmx-ach.is-warn'); i++) await sleep(100);
  const b2 = env2.w.document.querySelector('.wmx-ach');
  assert.ok(b2.classList.contains('is-warn'), 'avertissement');
  assert.match(b2.textContent, /Aucune récompense réclamée/);
  assert.deepEqual([...claimed], [], 'rien réclamé');
  assert.equal(claimed.clicks, 2, 'le troisième n’a pas été tenté (arrêt après deux refus)');
  assert.match(b2.textContent, /Réessayer \(3\)/, 'bouton pour réessayer');
  env2.close();

  const env3 = createEnv({ fetchImpl: async () => json({}) });
  achievementsPage(env3.w, [{ title: 'Débutant', reward: 10 }]);
  for (const f of env3.WMX.features) if (f.name === 'achievements') f.init();
  await sleep(400);
  assert.ok(!env3.w.document.querySelector('.wmx-ach'), 'rien à réclamer : pas de bandeau');
  env3.close();
});

test('statistiques d’ouverture : un paquet enregistré en détail (raretés, cartes illustrées, déjà possédées d’après owned_copies, paquet PRO)', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  for (const f of WMX.features) if (f.name === 'stats') f.init();
  const card = (id, rarity, img = true, ucid = `u-${id}`) => ({ id, rarity, image_url: img ? 'https://img/x.jpg' : '', hide_image: false, nsfw_image: false, user_card_id: ucid, wikipedia_title: `Carte ${id}` });
  const cards = [card('a', 'commun'), card('b', 'commun', false), card('c', 'rare'), card('d', 'super_rare'), card('d', 'super_rare', true, 'u-d2')];
  // « a » existait déjà (un autre exemplaire u-old) ; « d » est tirée deux fois dans le paquet (la seconde compte comme déjà possédée).
  const owned = [{ id: 'u-old', card_id: 'a' }, { id: 'u-a', card_id: 'a' }, { id: 'u-b', card_id: 'b' }, { id: 'u-c', card_id: 'c' }, { id: 'u-d', card_id: 'd' }, { id: 'u-d2', card_id: 'd' }];
  w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/packs/open', method: 'POST', status: 200, data: { cards, owned_copies: owned } } }));
  w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/packs/pro-daily', method: 'POST', status: 200, data: { cards: [card('e', 'ultra_rare')], owned_copies: [{ id: 'u-e', card_id: 'e' }] } } }));
  for (let i = 0; i < 30 && (env.mem.packLog || []).length < 2; i++) await sleep(50);
  const [p1, p2] = env.mem.packLog;
  assert.equal(p1.r, 'C,C,R,SR,SR');
  assert.equal(p1.img, 4, 'une carte sans illustration');
  assert.equal(p1.dup, 2, '« a » déjà possédée, et le second « d » du paquet');
  assert.equal(p1.pro, false);
  assert.equal(p2.pro, true, 'paquet PRO du jour reconnu');
  assert.equal(env.mem.history[new Date().toLocaleDateString('sv-SE')].packs, 2, 'historique par jour toujours tenu');
  env.close();
});

test('page Paquets : bouton « Statistiques » sous « Comment ça marche ? » ; fenêtre : chiffres clés, chance (jauge, courbe, périodes), raretés obtenues et attendues', async () => {
  const env = createEnv({ fetchImpl: async (u) => (/\/api\/cards/.test(String(u)) ? json({ total: 2800079, rarityCounts: { C: 2094904, PC: 468940, R: 163529, SR: 60193, UR: 10848, L: 1665 } }) : json({})) });
  const { w, WMX } = env;
  const day = (offset) => { const d = new Date(); d.setDate(d.getDate() - offset); return d.toLocaleDateString('sv-SE'); };
  env.mem.history = { [day(1)]: { packs: 99, cards: 495, rarity: { C: 370, PC: 82, R: 30, SR: 10, UR: 3, L: 0 } }, [day(0)]: { packs: 11, cards: 55, rarity: { C: 40, PC: 9, R: 3, SR: 2, UR: 1, L: 0 } } };
  const now = Date.now();
  env.mem.packLog = Array.from({ length: 20 }, (_, i) => ({ t: now - (20 - i) * 60000, r: i === 5 ? 'C,C,PC,SR,UR' : 'C,C,C,PC,R', img: 3, dup: i % 4 === 0 ? 1 : 0, pro: false }));
  w.history.pushState({}, '', '/pulls');
  w.document.body.innerHTML = '<main><h1>Ouvrir un paquet</h1><p>Découvrez 5 nouvelles cartes</p><button>Comment ça marche ?</button><button>Ouvrir</button></main>';
  for (const f of WMX.features) if (f.name === 'pack-stats') f.init();
  const btn = w.document.querySelector('.wmx-ps-open');
  assert.ok(btn, 'bouton ajouté');
  assert.equal(btn.textContent, 'Statistiques');
  assert.equal(btn.parentElement.previousElementSibling.textContent, 'Comment ça marche ?', 'juste sous « Comment ça marche ? »');
  btn.click();
  for (let i = 0; i < 40 && !w.document.querySelector('.wmx-ps'); i++) await sleep(50);
  const dlg = w.document.querySelector('.wmx-ps');
  assert.ok(dlg, 'fenêtre ouverte');
  const kpis = [...dlg.querySelectorAll('.wmx-ps-kpi')].map((k) => k.textContent);
  assert.match(kpis[0], /Paquets ouverts\s*110/);
  assert.match(kpis[1], /Par jour\s*55/);
  assert.match(kpis[1], /Aujourd’hui\s*11/);
  assert.match(kpis[1], /Record\s*99 le/);
  assert.match(kpis[2], /Cartes illustrées\s*60/);
  assert.match(kpis[3], /Déjà possédées\s*5/);
  assert.equal(dlg.querySelectorAll('.wmx-ps-kpi').length, 4, 'ni « que des communes », ni cartes enregistrées, ni shiny');
  assert.ok(dlg.querySelector('.wmx-ps-verdict'), 'verdict de chance');
  assert.match(dlg.textContent, /joueurs sur 100/);
  assert.match(dlg.textContent, /une Ultra rare vaut environ 15 Rares, une Légendaire environ 98/);
  assert.ok(dlg.querySelector('.wmx-ps-marker'), 'jauge');
  assert.equal(dlg.querySelectorAll('.wmx-ps-rar-row').length, 6, 'une ligne par rareté');
  assert.match(dlg.textContent, /collection globale du jeu \(2\s800\s079 cartes\)/);
  assert.doesNotMatch(dlg.textContent, /σ|😔|·/, 'ni symbole mathématique, ni émoji, ni points de séparation');
  // « Tout l'historique » : 110 paquets mais 20 détaillés seulement → un point par jour, qui finit sur la chance de la jauge.
  assert.match(dlg.querySelector('.wmx-ps-luck h4').textContent, /Jour après jour/);
  assert.equal(dlg.querySelector('.wmx-ps-svg polyline').getAttribute('points').split(' ').length, 2, 'deux jours, deux points');
  assert.match(dlg.querySelector('.wmx-ps-curve-note').textContent, /Un point par jour/);
  // Période « 100 derniers paquets » : la courbe (20 paquets détaillés) s'affiche.
  [...dlg.querySelectorAll('.wmx-ps-seg button')].find((b) => /100 derniers/.test(b.textContent)).click();
  assert.ok(w.document.querySelector('.wmx-ps .wmx-ps-svg polyline'), 'courbe de la chance');
  assert.match(w.document.querySelector('.wmx-ps-count').textContent, /20\s*paquets/);
  assert.match(w.document.querySelector('.wmx-ps .wmx-ps-luck h4').textContent, /Au fil des paquets/);
  assert.equal(w.document.querySelector('.wmx-ps .wmx-ps-svg polyline').getAttribute('points').split(' ').length, 20, 'un point par paquet détaillé');
  assert.match(w.document.querySelector('.wmx-ps-curve-note').textContent, /Seuls 20 paquets/);
  // « Aujourd'hui » : 11 paquets d'après les totaux, tous détaillés ou non selon l'heure : la courbe reste paquet par paquet.
  [...w.document.querySelectorAll('.wmx-ps-seg button')].find((b) => /Aujourd/.test(b.textContent)).click();
  assert.match(w.document.querySelector('.wmx-ps .wmx-ps-luck h4').textContent, /Au fil des paquets/);
  w.document.querySelector('.wmx-ps .wmx-dlg-x').click();
  assert.ok(!w.document.querySelector('.wmx-ps'), 'fermée');
  env.close();
});

test('statistiques : un jour partiellement détaillé, la courbe part des paquets sans détail et finit sur le chiffre de la jauge', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  const today = new Date().toLocaleDateString('sv-SE');
  // 30 paquets aujourd'hui (dont une Légendaire, ouverte avant le détail), les 5 derniers seulement sont détaillés.
  env.mem.history = { [today]: { packs: 30, cards: 150, rarity: { C: 109, PC: 27, R: 10, SR: 3, UR: 0, L: 1 } } };
  env.mem.packLog = Array.from({ length: 5 }, (_, i) => ({ t: Date.now() - (5 - i), r: 'C,C,C,PC,PC', img: 2, dup: 0, pro: false }));
  w.history.pushState({}, '', '/pulls');
  w.document.body.innerHTML = '<main><button>Comment ça marche ?</button></main>';
  for (const f of WMX.features) if (f.name === 'pack-stats') f.init();
  w.document.querySelector('.wmx-ps-open').click();
  for (let i = 0; i < 40 && !w.document.querySelector('.wmx-ps'); i++) await sleep(50);
  const dlg = w.document.querySelector('.wmx-ps');
  [...dlg.querySelectorAll('.wmx-ps-seg button')].find((b) => /Aujourd/.test(b.textContent)).click();
  const pts = dlg.querySelector('.wmx-ps-svg polyline').getAttribute('points').split(' ');
  assert.equal(pts.length, 6, 'un point de départ puis un par paquet détaillé');
  const shown = Number(dlg.querySelector('.wmx-ps-marker b').textContent);
  const lastY = Number(pts[pts.length - 1].split(',')[1]);
  const end = Math.round((1 - (lastY - 6) / 158) * 100); // y du dernier point → chance
  assert.ok(Math.abs(end - shown) <= 1, `courbe ${end}, jauge ${shown}`);
  assert.match(dlg.querySelector('.wmx-ps-axis').textContent, /25 premiers paquets30e paquet/);
  assert.match(dlg.querySelector('.wmx-ps-curve-note').textContent, /vos 25 premiers paquets/);
  env.close();
});

test('statistiques : deux clics de suite n’ouvrent qu’une fenêtre, qui se referme ; elle ne dépend pas de la réponse du jeu', async () => {
  const env = createEnv({ fetchImpl: () => new Promise(() => {}) }); // jeu qui ne répond jamais
  const { w, WMX } = env;
  w.history.pushState({}, '', '/pulls');
  w.document.body.innerHTML = '<main><button>Comment ça marche ?</button></main>';
  for (const f of WMX.features) if (f.name === 'pack-stats') f.init();
  const btn = w.document.querySelector('.wmx-ps-open');
  btn.click(); btn.click();
  for (let i = 0; i < 40 && !w.document.querySelector('.wmx-ps'); i++) await sleep(50);
  await sleep(200);
  assert.equal(w.document.querySelectorAll('.wmx-ps').length, 1, 'une seule fenêtre');
  w.document.querySelector('.wmx-ps .wmx-dlg-x').click();
  assert.equal(w.document.querySelectorAll('.wmx-ps').length, 0, 'elle se referme');
  env.close();
});

test('file des opérations : « settle » met la file en pause entre deux opérations (une opération ajoutée n’est pas prise) jusqu’à « release »', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { WMX } = env;
  assert.equal(await WMX.quick.settle(500), true, 'file au repos : rendue aussitôt');
  WMX.quick.bulk('favorite', [{ card_id: 'q1', title: 'Carte', rarity: 'C' }], { want: 'on' });
  await sleep(700);
  assert.equal(env.mem.quickQueue.length, 1, 'en pause : l’opération reste dans la file mémorisée (non prise)');
  assert.equal(WMX.quick.isRunning(), true);
  WMX.quick.release();
  for (let i = 0; i < 100 && env.mem.quickQueue.length; i++) await sleep(50);
  assert.equal(env.mem.quickQueue.length, 0, 'pause levée : l’opération est prise');
  env.close();
});

/** Page Paquets simulée : N paquets en stock ; le 2e paquet reçoit « limite quotidienne » (corps du jeu au choix). */
function dailyLimitPage(env, { stock = 5, limitBody = { error: 'Limite quotidienne atteinte', rate_limit_daily: true }, limitAt = 2, limitStatus = 429 } = {}) {
  const { w } = env;
  Object.defineProperty(w.HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent; } });
  w.history.pushState({}, '', '/pulls');
  const page = w.document.createElement('main');
  page.innerHTML = '<h1>Ouvrir un paquet</h1><button id="open">Ouvrir</button><div id="cnt"></div>';
  w.document.body.append(page);
  const st = { stock, calls: 0, limited: false };
  const paint = () => { w.document.getElementById('cnt').textContent = `${st.stock} / 20 paquets disponibles`; };
  paint();
  w.document.getElementById('open').addEventListener('click', () => {
    st.calls += 1;
    const n = st.calls;
    w.dispatchEvent(new w.CustomEvent('wmx:start', { detail: { url: '/api/packs/open' } }));
    setTimeout(() => {
      if (n >= limitAt && !st.reopened) { st.limited = true; return w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/packs/open', method: 'POST', status: limitStatus, data: limitBody } })); }
      st.stock -= 1; paint();
      w.dispatchEvent(new w.CustomEvent('wmx:api', { detail: { url: '/api/packs/open', method: 'POST', status: 200, data: { cards: Array.from({ length: 5 }, (_, i) => ({ id: `d${n}-${i}`, wikipedia_title: `D ${n}-${i}`, rarity: 'commun' })) } } }));
    }, 30);
  });
  return st;
}

test('ouverture auto : « limite quotidienne » met en pause au lieu d’arrêter (cartes gardées, nouvel essai plus tard, pause mémorisée) ; la boucle n’insiste pas pendant la pause', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  const st = dailyLimitPage(env);
  mem.autoRun = { on: true, t: Date.now() - 1000, buffer: [], opened: 0, nextAt: Date.now() - 1000 }; // échéance déjà passée : la reprise ouvre aussitôt
  let shown = null;
  WMX.reveal = (cards) => { shown = cards; };
  await WMX.features.find((x) => x.name === 'boosters').init();
  WMX.settings.openParallel = false;
  WMX.settings.speed = 'instant';
  WMX.settings.images = false;
  const status = () => w.document.querySelector('.wmx-status')?.textContent || '';
  for (let i = 0; i < 100 && !st.limited; i++) await sleep(100);
  assert.ok(st.limited, 'le jeu a répondu « limite quotidienne »');
  await sleep(1500);
  assert.ok(w.document.documentElement.classList.contains('wmx-auto-on'), 'l’ouverture auto reste active');
  assert.equal(shown, null, 'les cartes ne sont pas montrées : elles sont gardées de côté');
  assert.match(status(), /Limite quotidienne atteinte · nouvel essai à \d{2}:\d{2}/);
  const saved = await WMX.store.get('autoRun', null);
  assert.equal(saved.on, true);
  assert.equal(saved.buffer.length, 5, 'les 5 cartes du premier paquet sont gardées');
  const wait = saved.limitUntil - Date.now();
  assert.ok(wait > 29 * 60000 && wait <= 30 * 60000, `nouvel essai dans 30 min par défaut : ${Math.round(wait / 60000)} min`);
  assert.equal(saved.nextAt, saved.limitUntil, 'l’échéance de la boucle est la fin de la pause');
  const calls = st.calls;
  await sleep(2500);
  assert.equal(st.calls, calls, 'aucune nouvelle demande pendant la pause (même avec du stock)');
  assert.match(w.document.querySelector('.wmx-note')?.textContent || '', /Limite quotidienne atteinte/, 'une notification prévient');
  env.close();
});

test('ouverture auto : l’heure de reprise donnée par le jeu (retry_after) fixe la fin de la pause', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { mem, WMX } = env;
  const st = dailyLimitPage(env, { limitAt: 1, limitBody: { error: 'Limite quotidienne', rate_limit_daily: true, retry_after: 7200 } });
  mem.autoRun = { on: true, t: Date.now() - 1000, buffer: [], opened: 0, nextAt: Date.now() - 1000 };
  await WMX.features.find((x) => x.name === 'boosters').init();
  WMX.settings.openParallel = false; WMX.settings.speed = 'instant'; WMX.settings.images = false;
  for (let i = 0; i < 100 && !st.limited; i++) await sleep(100);
  await sleep(800);
  const saved = await WMX.store.get('autoRun', null);
  const wait = saved.limitUntil - Date.now();
  assert.ok(wait > 119 * 60000 && wait < 122 * 60000, `heure de reprise donnée par le jeu : 2 h (+ marge) : ${Math.round(wait / 60000)} min`);
  env.close();
});

test('ouverture auto : la pause finie, l’ouverture reprend toute seule (le jeu rouvre) et la pause est effacée', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { mem, WMX } = env;
  const st = dailyLimitPage(env, { limitAt: 99, stock: 2 });
  const until = Date.now() + 2000;
  mem.autoRun = { on: true, t: Date.now() - 1000, buffer: [{ id: 'x1' }], opened: 1, nextAt: until, limitUntil: until };
  await WMX.features.find((x) => x.name === 'boosters').init();
  WMX.settings.openParallel = false; WMX.settings.speed = 'instant'; WMX.settings.images = false;
  await sleep(1000);
  assert.equal(st.calls, 0, 'pendant la pause : rien');
  for (let i = 0; i < 100 && st.stock > 0; i++) await sleep(100);
  assert.equal(st.stock, 0, 'la pause finie, les 2 paquets sont ouverts');
  for (let i = 0; i < 100 && (await WMX.store.get('autoRun', null))?.buffer?.length < 11; i++) await sleep(100);
  const saved = await WMX.store.get('autoRun', null);
  assert.equal(saved.limitUntil, 0, 'plus de pause mémorisée');
  assert.equal(saved.buffer.length, 11, 'cartes d’avant la pause + celles des 2 paquets');
  env.close();
});

test('ouverture auto : réglage « attendre et réessayer » désactivé : ancien comportement (l’ouverture s’arrête et montre les cartes)', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  const st = dailyLimitPage(env);
  mem.wmxSettings = { dailyLimitWait: false };
  mem.autoRun = { on: true, t: Date.now() - 1000, buffer: [], opened: 0, nextAt: Date.now() - 1000 };
  let shown = null;
  WMX.reveal = (cards) => { shown = cards; };
  await WMX.features.find((x) => x.name === 'boosters').init();
  WMX.settings.openParallel = false; WMX.settings.speed = 'instant'; WMX.settings.images = false;
  for (let i = 0; i < 100 && !st.limited; i++) await sleep(100);
  for (let i = 0; i < 40 && !shown; i++) await sleep(100);
  assert.ok(!w.document.documentElement.classList.contains('wmx-auto-on'), 'l’ouverture auto s’est arrêtée');
  assert.equal(shown?.length, 5, 'et les cartes tirées sont montrées');
  assert.equal(await WMX.store.get('autoRun', null), null);
  env.close();
});

test('ouverture auto : reprise après rechargement pendant une pause « limite quotidienne » : pas de nouvelle demande avant l’heure', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, mem, WMX } = env;
  const st = dailyLimitPage(env, { limitAt: 99 });
  const until = Date.now() + 20 * 60000;
  mem.autoRun = { on: true, t: Date.now() - 1000, buffer: [{ id: 'x1' }], opened: 1, nextAt: until, limitUntil: until };
  await WMX.features.find((x) => x.name === 'boosters').init();
  WMX.settings.openParallel = false; WMX.settings.speed = 'instant'; WMX.settings.images = false;
  await sleep(2500);
  assert.equal(st.calls, 0, 'la pause continue : aucune demande');
  assert.match(w.document.querySelector('.wmx-status')?.textContent || '', /Limite quotidienne atteinte · nouvel essai à \d{2}:\d{2}/);
  assert.equal((await WMX.store.get('autoRun', null)).limitUntil, until, 'la fin de pause est conservée');
  env.close();
});

test('assistant de vente, plusieurs étiquettes de vente : l’étiquette de chaque carte est relevée AVANT la mise en vente ; le jeu l’ayant retirée, la bonne est remise (et non la première) — mémoire normale comme rattrapage', async () => {
  const now = Date.now();
  const end = (ms) => new Date(Date.now() - ms).toISOString();
  const market = { selling: [], history: [
    { card_id: 'a1', status: 'settled_unsold', owned: true, end_at: end(20 * 60000), snapshot_rarity: 'R', card: { wikipedia_title: 'Carte A' } },
    { card_id: 'b2', status: 'settled_unsold', owned: true, end_at: end(20 * 60000), snapshot_rarity: 'R', card: { wikipedia_title: 'Carte B' } },
  ] };
  const env = createEnv({ fetchImpl: async () => json({ selling: market.selling, bidding: [], won: [{ winner_id: ME }], history: market.history }) });
  const { WMX } = env;
  const card = (id, tag) => ({ card_id: id, title: 'Carte ' + id, rarity: 'R', count: 1, starred: false, tags: [{ name: tag }] });
  let inv = [card('a1', 'VENTE'), card('b2', 'VENTE-2')]; // deux étiquettes de vente : A porte la 1re, B la 2e
  WMX.inventory.items = () => inv;
  WMX.inventory.isLoading = () => false;
  const calls = [];
  WMX.quick.bulk = (type, items, extra) => items.forEach((i) => calls.push([type, i.card_id, extra?.tag]));
  WMX.journal.add = () => {};
  Object.assign(WMX.settings, { autoSell: true, autoSellTags: 'VENTE, VENTE-2', autoSellMax: 5 });
  const S = WMX.autoSell.state();
  S.leader = true;
  await WMX.autoSell.tick();
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['launch', 'a1'], ['launch', 'b2']], 'les deux cartes sont mises en file');
  assert.deepEqual(Array.from(S.origin.b2.tags), ['VENTE-2'], 'étiquette d’origine relevée au choix de la carte, avant l’envoi au jeu');
  assert.deepEqual(Array.from((await WMX.store.get('autoSellOrigin', {})).b2.tags), ['VENTE-2'], 'et gardée dans le stockage');
  // Le jeu a retiré les étiquettes (mise en vente) et la copie locale le reflète déjà : avant, la mémoire était vide.
  inv = [{ ...card('a1', 'x'), tags: [] }, { ...card('b2', 'x'), tags: [] }];
  calls.length = 0;
  WMX.autoSell.retag.remember('b2', 'Carte b2');
  assert.deepEqual(Array.from(WMX.autoSell.retag.memory().b2.tags), ['VENTE-2'], 'la mémoire de réétiquetage connaît la 2e étiquette malgré la copie déjà vidée');
  // Mémoire perdue (autre onglet…) : le rattrapage remet l'étiquette d'origine, pas la première de la liste.
  for (const id of Object.keys(WMX.autoSell.retag.memory())) delete WMX.autoSell.retag.memory()[id];
  S.log.a1 = [now - 30 * 60000]; S.log.b2 = [now - 30 * 60000];
  await WMX.autoSell.retag.pass();
  const t = Object.fromEntries(Object.values(WMX.autoSell.retag.memory()).map((m) => [m.title, Array.from(m.tags)]));
  assert.deepEqual(t, { 'Carte A': ['VENTE'], 'Carte B': ['VENTE-2'] }, 'rattrapage : chaque carte retrouve SON étiquette de vente');
  env.close();
});

test('assistant de vente, rotation : chaque carte passe une fois par tour (sans limite par jour), puis un nouveau tour commence ; l’état dit où en est le tour ; « Réinitialiser » commence un nouveau tour', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { WMX } = env;
  const card = (id, avg) => ({ card_id: id, title: 'Carte ' + id, rarity: 'R', count: 1, starred: false, tags: [{ name: 'VENTE' }], avg });
  const items = ['k1', 'k2', 'k3', 'k4', 'k5', 'k6'].map((id, i) => card(id, 600 - i * 10));
  WMX.inventory.items = () => items;
  WMX.inventory.isLoading = () => false;
  WMX.prices.get = (id) => ({ avg: items.find((c) => c.card_id === id)?.avg || 0 });
  let listener = null;
  WMX.quick.onResult = (cb) => { listener = cb; return () => {}; };
  await WMX.features.find((x) => x.name === 'auto-sell').init();
  const launched = [];
  WMX.quick.bulk = (type, list) => list.forEach((i) => { if (type === 'launch') { launched.push(i.card_id); listener({ type: 'launch', item: i }, { ok: true }); } });
  WMX.journal.add = () => {};
  Object.assign(WMX.settings, { autoSell: true, autoSellTags: 'VENTE', autoSellMax: 2, autoSellCap: 100000, autoSellRotate: true });
  const S = WMX.autoSell.state();
  S.leader = true;
  const pass = async () => { launched.length = 0; await WMX.autoSell.tick(); return [...launched]; };
  assert.deepEqual(await pass(), ['k1', 'k2'], 'tour 1 : les 2 meilleures moyennes d’abord');
  assert.match(WMX.autoSell.line().text, /en file/);
  assert.deepEqual(await pass(), ['k3', 'k4'], 'les deux premières ne repassent pas : les suivantes');
  assert.equal(S.shared.round.done, 2, 'l’état publié date du début de la passe : k1 et k2 étaient passées');
  assert.equal(S.shared.round.total, 6);
  assert.equal(S.shared.round.n, 1);
  assert.deepEqual(await pass(), ['k5', 'k6']);
  assert.equal(S.shared.round.done, 4, 'puis 4 sur 6');
  await sleep(150);
  assert.equal(Object.keys((await WMX.store.get('autoSellRound', null)).done).length, 6, 'tour mémorisé, partagé entre les onglets');
  S.log.k1 = [Date.now() - 1000, Date.now() - 2000, Date.now() - 3000, Date.now() - 4000, Date.now() - 5000]; // bien au-delà de la limite par 24 h
  assert.deepEqual(await pass(), ['k1', 'k2'], 'tour 2 : tout le monde repasse, la limite par 24 h ne s’applique pas en rotation');
  assert.equal(S.round.n, 2);
  assert.equal(S.shared.round.n, 2);
  assert.equal(S.shared.round.done, 0, 'tour 2 : compteur remis à zéro');
  assert.ok(!S.shared.excluded.some((e) => e.reason === 'round'), 'la liste des cartes mises de côté n’est pas noyée par les cartes déjà passées');
  await WMX.autoSell.resetSkips();
  await sleep(150);
  assert.equal(S.round.n, 3, 'réinitialiser : un nouveau tour (le numéro ne recule jamais)');
  assert.ok(Object.keys(S.round.done).every((id) => ['k1', 'k2'].includes(id)), 'seules les 2 cartes de la passe lancée par la réinitialisation sont passées dans ce nouveau tour');
  // Rotation désactivée : comportement d'avant (les mêmes cartes d'abord, limite par 24 h).
  WMX.settings.autoSellRotate = false;
  S.round = { n: 9, done: { k1: 1, k2: 1 }, since: Date.now() };
  assert.deepEqual(await pass(), ['k1', 'k2'], 'sans rotation, le tour est ignoré');
  env.close();
});

test('réglages : « Rotation des cartes » masque la limite par 24 h (elle n’a plus de sens) et se garde', async () => {
  const env = createEnv({ fetchImpl: async () => json({}) });
  const { w, WMX } = env;
  WMX.openSettings('Assistant de vente');
  const row = (label) => [...w.document.querySelectorAll('.wmx-setrow')].find((r) => r.querySelector('strong')?.textContent === label);
  const rot = row('Rotation des cartes');
  assert.ok(rot, 'le réglage existe');
  assert.equal(rot.querySelector('.wmx-switch').getAttribute('aria-checked'), 'false', 'désactivée par défaut');
  assert.equal(row('Limiter les remises en vente').hidden, false);
  assert.equal(row('Mises en vente par carte (sur 24 h)').hidden, false);
  rot.querySelector('.wmx-switch').click();
  assert.equal(row('Limiter les remises en vente').hidden, true, 'rotation : plus de limite par 24 h');
  assert.equal(row('Mises en vente par carte (sur 24 h)').hidden, true);
  [...w.document.querySelectorAll('.wmx-modal footer .wmx-btn')].find((b) => b.textContent === 'Appliquer').click();
  await sleep(300);
  assert.equal(WMX.settings.autoSellRotate, true);
  WMX.openSettings('Assistant de vente');
  assert.equal(row('Mises en vente par carte (sur 24 h)').hidden, true, 'rouvert : toujours masqué');
  row('Rotation des cartes').querySelector('.wmx-switch').click();
  assert.equal(row('Limiter les remises en vente').hidden, false, 'rotation coupée : la limite revient');
  assert.equal(row('Mises en vente par carte (sur 24 h)').hidden, false);
  env.close();
});

test('écran serré : le jeu passe sa navigation en barre du bas, les bulles (enchères, paquets) et le menu se mettent sur le bord gauche, au-dessus de cette barre ; grand écran : à droite de la barre latérale', async () => {
  const env = createEnv({ fetchImpl: async () => json({ selling: [], bidding: [], won: [{ winner_id: ME }], history: [] }) });
  const { w, WMX } = env;
  w.WMX.RARITY_RGB = w.WMX.RARITY_RGB || { C: '1 1 1', PC: '1 1 1', R: '1 1 1', SR: '1 1 1', UR: '1 1 1', L: '1 1 1' };
  const rect = (r) => ({ left: 0, ...r, x: 0, y: r.top, toJSON() {} });
  const nav = w.document.createElement('nav');
  w.document.body.append(nav);
  const setNav = (r) => { nav.getBoundingClientRect = () => rect(r); };
  Object.defineProperty(w, 'innerHeight', { configurable: true, value: 800 });
  Object.defineProperty(w, 'innerWidth', { configurable: true, value: 888 });
  // barre du bas (écran serré) : 888 de large, 113 de haut, collée en bas
  setNav({ top: 687, bottom: 800, right: 888, width: 888, height: 113 });
  assert.deepEqual({ ...WMX.dom.bubbleLayout() }, { compact: true, edge: 0, left: 12, lift: 101 }, 'barre du bas reconnue : bord gauche, remonté de sa hauteur (− 12)');
  // barre latérale (grand écran)
  setNav({ top: 0, bottom: 800, right: 256, width: 256, height: 800 });
  assert.deepEqual({ ...WMX.dom.bubbleLayout() }, { compact: false, edge: 256, left: 272, lift: 0 }, 'barre latérale : à sa droite');
  // aucune barre reconnue : comportement d'avant
  nav.remove();
  assert.deepEqual({ ...WMX.dom.bubbleLayout() }, { compact: false, edge: 256, left: 272, lift: 0 });
  w.document.body.append(nav);
  setNav({ top: 687, bottom: 800, right: 888, width: 888, height: 113 });
  for (const f of WMX.features) if (['auctions', 'boosters'].includes(f.name)) await f.init?.();
  await sleep(700);
  const bubble = w.document.querySelector('.wmx-bubble');
  const dial = w.document.querySelector('.wmx-pdial');
  const panel = w.document.querySelector('.wmx-panel');
  assert.equal(bubble.style.left, '12px', 'bulle des enchères sur le bord gauche');
  assert.equal(dial.style.left, '12px', 'cadran des paquets aussi');
  assert.equal(panel.style.left, '12px', 'et le menu des paquets');
  for (const e of [bubble, dial, panel]) assert.equal(e.style.getPropertyValue('--wmx-lift'), '101px', 'remontés au-dessus de la barre du bas');
  // l'écran s'élargit : la barre latérale revient, les bulles repartent à sa droite
  setNav({ top: 0, bottom: 800, right: 256, width: 256, height: 800 });
  w.dispatchEvent(new w.Event('resize'));
  await sleep(100);
  assert.equal(bubble.style.left, '272px');
  assert.equal(dial.style.left, '272px');
  assert.equal(bubble.style.getPropertyValue('--wmx-lift'), '0px');
  env.close();
});

test.done();
