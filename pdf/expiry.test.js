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
