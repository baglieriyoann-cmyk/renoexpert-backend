'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { flagExpired } = require('./expiry');
const { reconcileWithDocuments } = require('./reconcile');
const documentCheck = require('./documentCheck');
const { guardMerchantReport } = require('./reportGuard');

const now = new Date(2026, 11, 30);
const report = [
  '| Validité contrôle assainissement | Modéré | échéance 26/10/2026 — toujours valable à ce jour mais à confirmer |',
  'Points forts de commercialisation : surface, assainissement conforme, prix accessible.',
  '## Assainissement',
  'Soit une échéance au 26/10/2026 — toujours dans la période de validité à ce jour.',
  'DPE valable jusqu’au 24/10/2031, toujours en cours de validité.'
].join('\n');

test('une validité échue n’est jamais présentée comme en cours', () => {
  const { analysis, sanitationExpiredOn } = flagExpired(report, now);
  assert.equal(sanitationExpiredOn, '26/10/2026');
  assert.doesNotMatch(analysis, /toujours valable à ce jour|dans la période|assainissement conforme/);
  assert.equal(analysis.match(/validité dépassée depuis le 26\/10\/2026/g).length, 2);
  assert.match(analysis, /24\/10\/2031, toujours en cours de validité/);
  assert.equal(flagExpired(analysis, now).analysis, analysis);
});

test('avant l’échéance, rien ne change', () => {
  assert.equal(flagExpired(report, new Date(2026, 5, 1)).analysis, report);
});

test('la réécriture sur le DPE garde la puce et le libellé, sans répéter la réserve', () => {
  const section = '- DPE relevé dans le document joint — classe actuelle : D.';
  const line = '- **Performance** : le passage en classe C valorisera le bien. Toute classe après travaux citée ici est un **objectif non vérifié**.';
  assert.equal(reconcileWithDocuments(line, section).analysis,
    '- **Performance** : Le passage en classe C reste un objectif non vérifié : aucun calcul de DPE ne porte sur les travaux chiffrés.');
});

test('un affinement sans document signale que le contrôle vient de l’analyse précédente', () => {
  const once = documentCheck.restoreDocumentSection('## Synthèse\nTexte.', '- Documents reçus par l’analyse : 1.');
  assert.match(once, /n’ont pas été relus/);
  const { previous } = documentCheck.takeDocumentSection(once);
  assert.equal(documentCheck.restoreDocumentSection(once, previous).match(/n’ont pas été relus/g).length, 1);
});

test('rapport complet : puce vide retirée, échéance signalée, « sans cette économie » corrigé', () => {
  const { report: base, input } = require('./fixtures/margny');
  const added = '\n-\n\n## Assainissement\nSoit une échéance au 26/10/2026 — toujours dans la période de validité à ce jour.\n';
  const markdown = typeof base === 'function' ? base() : base;
  const { analysis } = guardMerchantReport(markdown.replace('## Tableau financier', 'Sans cette économie, l’opération ne serait pas rentable au prix demandé.\n' + added + '\n## Tableau financier'), { ...input, now });
  assert.doesNotMatch(analysis, /^-\s*$/m);
  assert.doesNotMatch(analysis, /ne serait pas rentable|toujours dans la période/);
  assert.match(analysis, /la marge resterait positive/);
  assert.match(analysis, /Assainissement : validité du contrôle dépassée depuis le 26\/10\/2026/);
  assert.equal(guardMerchantReport(analysis, { ...input, now }).analysis, analysis);
});

test('la mention de la date du jour ne reste pas dans le rapport', () => {
  assert.equal(flagExpired('Contrôle échu depuis le 26/10/2026 (date du jour : 30/12/2026). Suite.', now).analysis,
    'Contrôle échu depuis le 26/10/2026. Suite.');
});

test('un poste dont le libellé contient « total » reste compté dans les travaux', () => {
  const { report, input } = require('./fixtures/margny');
  // Sans totaux écrits en clair : les travaux s’additionnent depuis le tableau
  const base = (typeof report === 'function' ? report() : report).replace(/^- \*\*(?:Matériaux|Main d.œuvre|Budget) total.*$/gm, '');
  const expected = guardMerchantReport(base, { ...input, now }).check.works;
  const row = base.split('\n').find(l => l.startsWith('| Peintures et sols |'));
  assert.ok(row, 'poste sols absent du jeu d’essai');
  const renamed = row.replace(/^(\|[^|]*?)\s*\|/, '$1 (82 m² total) |');
  const { check } = guardMerchantReport(base.replace(row, renamed), { ...input, now });
  assert.equal(check.works.materialsEstimate, expected.materialsEstimate);
  assert.equal(check.works.labourTheoretical, expected.labourTheoretical);
});

test('avec une marge économique positive, aucune phrase ne l’annonce négative', () => {
  const { report, input } = require('./fixtures/margny');
  const base = typeof report === 'function' ? report() : report;
  const rate = guardMerchantReport(base, { ...input, now }).check.rate.toFixed(1).replace('.', ',');
  const text = [
    'Si l’opérateur devait faire appel à des artisans, le budget augmenterait et la marge brute deviendrait négative au prix demandé.',
    'Sans l’économie de main d’œuvre, les travaux coûteraient plus cher. La marge deviendrait négative.',
    'La marge ressort à ' + rate + ' % du coût total incluant main d’œuvre économisée.'
  ].join('\n\n');
  const { analysis, check } = guardMerchantReport(base.replace('## Tableau financier', text + '\n\n## Tableau financier'), { ...input, now });
  assert.ok(check.economic.margin > 0);
  assert.doesNotMatch(analysis, /deviendrait négative|incluant main/);
  assert.match(analysis, /hors main-d’œuvre, non payée/);
  assert.equal(guardMerchantReport(analysis, { ...input, now }).analysis, analysis);
});

test('« non vérifié » n’est pas écrit deux fois', () => {
  const section = '- DPE relevé dans le document joint — classe actuelle : D.';
  const out = reconcileWithDocuments('Rénovation énergétique (objectif D → C non vérifié), sols neufs.', section).analysis;
  assert.equal(out.match(/non vérifié/g).length, 1, out);
});

const merchant = [
  '## Synthèse', 'Marge brute : 37 200 € pour 142 800 €.',
  '## Tableau financier prévisionnel', '### Coûts', '- Prix achat : 110 000 €', '- Frais notaire MB (3 %) : 3 300 €',
  '- Travaux matériaux : 20 000 €', '- Travaux main d’œuvre : 0 €', '- Frais financiers : 4 000 €', '- Honoraires : 2 000 €',
  '- Commercialisation : 3 500 €', '- TOTAL : 142 800 €', '### Revenus', '- Prix de revente estimé : 180 000 €',
  '### Marge', '- Marge brute : 37 200 €', '- Rentabilité : 26,1 %', '',

  '### Hypothèses retenues', '- Financement : crédit 24 mois, montant emprunté ~100 000 €, taux ~4,5 %, frais financiers forfaitarisés à 4 000 €.',
  '## Travaux', 'Rentabilité économique : marge économique = 18 700 € soit 10,5 %.', '', '| Poste | Matériaux | Main d’œuvre | Total |', '|---|---|---|---|', '| Tout | 18 700 € | 18 500 € | 37 200 € |',
  '## Prix d’achat à proposer selon la marge visée', '| Scénario | Prix d’achat proposé | Marge brute résultante | Rentabilité |', '|---|---|---|---|',
  '| Offre réaliste (recommandée) | 97 000 € | 50 590 € | 39,1 % |', '',
  'La marge brute trésorerie de 29 700 € à ce prix reste acceptable, mais la marge économique (si l’on valorise la main-d’œuvre) descend à ~11 200 €.',
  '## Recommandation finale', '🟡 GO avec négociation'
].join('\n');

test('intérêts relevés d’après les hypothèses, marges fausses remplacées', () => {
  const { analysis, check } = guardMerchantReport(merchant, { prix_demande: '110000', now });
  assert.equal(check.complete, true, check.reason);
  assert.equal(check.cost, 147800);
  assert.equal(check.margin, 32200);
  assert.match(analysis, /Frais financiers : 9 000 €/);
  assert.match(analysis, /forfaitarisés à 9 000 €/);
  assert.doesNotMatch(analysis, /29 700|11 200|4 000 €|10,5 %/);
  assert.match(analysis, /32 200 € en trésorerie, 13 700 €/);
  assert.equal(guardMerchantReport(analysis, { prix_demande: '110000', now }).analysis, analysis);
});

test('les chiffres cerclés et caractères invisibles ne sortent pas en carrés', () => {
  const { parse } = require('./markdown');
  assert.equal(parse('Pack \u2460 + \u2461, proximi\u00adté')[0].text, 'Pack 1 + 2, proximité');
});
