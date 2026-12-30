'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { guardMerchantReport } = require('./reportGuard');
const documentCheck = require('./documentCheck');
const { extractDPE } = require('./core');

// Reproduction du cas audité : achat 110 000 €, revente réaliste 160 000 €
const sample = ({ frais = '3 500 € (≈ 18 mois à 3,5 %)', avis = '🟢 GO — Avec négociation obligatoire.' } = {}) => `# 💼 Dossier Marchand de Biens

## Synthèse exécutive
Maison à rénover.

## Analyse du bien
DPE estimé (aucun document fourni) : classe actuelle E.

## Tableau financier prévisionnel
### Coûts
- Prix achat : 110 000 €
- Frais notaire MB (3%) : 3 300 €
- Travaux matériaux : 20 000 €
- Frais financiers (18 mois à 3,5 %) : ${frais}
- Honoraires : 2 000 € (estimation)
- Commercialisation : ≈ 3 000 €
- TOTAL : 141 800 €
### Revenus
- Prix de revente prudent : 155 000 €
- Prix de revente réaliste : 160 000 €
- Prix de revente haut : 170 000 €
### Marge
- Marge brute : 18 200 €
- Rentabilité : 12,8 %

## Prix d'achat à proposer selon la marge visée 💰
| Scénario | Prix d'achat proposé | Marge brute résultante | Rentabilité |
|---|---|---|---|
| Offre prudente (marge sécurisée) | 90 000 € | 37 200 € | 26,0 % |
| Offre réaliste (recommandée) | 98 000 € | 29 200 € | 20,8 % |
| Offre plafond (marge minimale acceptable) | 106 000 € | 21 200 € | 15,0 % |

## Recommandation finale
${avis}`;

test('recalcule les trois offres malgré les montants annotés, sans additionner les hypothèses de revente', () => {
  const { analysis, check } = guardMerchantReport(sample(), { prix_demande: '110000' });
  assert.equal(check.complete, true);
  assert.equal(check.revenue, 160000);
  assert.equal(check.margin, 18200);
  assert.match(analysis, /90 000 € \| 38 800 € \| 32,0 %/);
  assert.match(analysis, /98 000 € \| 30 560 € \| 23,6 %/);
  assert.match(analysis, /106 000 € \| 22 320 € \| 16,2 %/);
});

test('un GO devient conditionnel quand l’offre recommandée est sous le prix demandé', () => {
  const { analysis } = guardMerchantReport(sample({ avis: '🟢 GO — Bel emplacement.' }), { prix_demande: '110000' });
  assert.match(analysis, /🟡 GO avec négociation — prix d’achat à viser : 98 000 €/);
  assert.doesNotMatch(analysis, /🟢/);
});

test('aucun GO quand les chiffres ne sont pas contrôlables, et alerte en tête', () => {
  const { analysis, check } = guardMerchantReport(sample({ frais: 'entre 3 000 et 5 000 €' }), { prix_demande: '110000' });
  assert.equal(check.complete, false);
  assert.match(analysis, /🟡 Avis à confirmer/);
  assert.ok(analysis.indexOf('## Chiffres à vérifier') < analysis.indexOf('## Synthèse'));
});

test('rejouer le contrôle ne change plus le texte', () => {
  for (const input of [sample(), sample({ frais: 'à confirmer' })]) {
    const once = guardMerchantReport(input, { prix_demande: '110000' }).analysis;
    assert.equal(guardMerchantReport(once, { prix_demande: '110000' }).analysis, once);
  }
});

const dpeD = { portee: 'logement', classe_energie: 'D', classe_ges: 'D', consommation_kwh_m2_an: 193, emissions_kg_co2_m2_an: 41, date_etablissement: '25/10/2021', valide_jusqu_au: '24/10/2031' };
const carrez = { m2: 82.88, type: 'Carrez' };
const context = { surface: '81', lots: [{ name: 'Lot 1', m2: '81' }], documentCount: 1, now: new Date(2026, 11, 30) };
const outside = text => documentCheck.takeDocumentSection(text).analysis;

test('le texte ne contredit plus le DDT, et la saisie est conservée', () => {
  const input = sample()
    .replace('Maison à rénover.', 'Maison à rénover, classée E. Aucun DPE n’a été fourni. Surface de 81 m².')
    .replace('DPE estimé (aucun document fourni) : classe actuelle E.', [
      'DPE estimé (aucun document fourni) : classe actuelle E.',
      '- DPE : E → B après travaux pour 8 000 €',
      'Après travaux : classe B.',
      'Il faut faire réaliser un DPE officiel.',
      '| DPE actuel | E |'
    ].join('\n'));
  const out = documentCheck.addDocumentSection(input, { dpe: [dpeD], surfaces: [carrez] }, context);
  const text = outside(out);
  assert.doesNotMatch(text, /aucun (?:DPE|document)|classée E|classe actuelle E|E → B|classe B|DPE officiel|\| E \|/i);
  assert.match(text, /classe D\. La classe après rénovation n’est pas connue/);
  assert.match(text, /Surface de 81 m²/);
  assert.match(out, /saisie : 81 m² ; document : 82,88 m² \(Carrez\)\. Écart de 1,88 m²/);
  assert.match(out, /avant travaux/);
  assert.deepEqual(extractDPE(out), { current: 'D', target: null, documented: true });
  const restored = documentCheck.restoreDocumentSection(text, documentCheck.takeDocumentSection(out).previous);
  // Seul ajout : l’avertissement que les documents n’ont pas été relus
  assert.equal(restored.replace(/- Contrôle repris de l’analyse précédente[^\n]*\n/, ''), out);
});

test('une classe conforme au document et un objectif annoncé comme tel sont conservés', () => {
  const input = sample().replace(/DPE estimé.*$/m, 'DPE actuel : classe D. Objectif après travaux : classe B.');
  const out = documentCheck.addDocumentSection(input, { dpe: [dpeD], surfaces: [] }, context);
  assert.match(out, /DPE actuel : classe D\. Objectif après travaux : classe B\./);
});

test('les objectifs de travaux et la réglementation ne sont pas effacés', () => {
  const kept = ['Travaux pour passer en classe C (isolation : 4 000 €).', 'Le passage de la classe D à la classe B suppose une PAC.',
    'Isolation des murs pour gagner la classe C.', 'La classe E sera interdite à la location en 2034.', 'Émissions GES : classe E.'].join('\n');
  const out = documentCheck.addDocumentSection(sample().replace(/DPE estimé.*$/m, kept), { dpe: [dpeD], surfaces: [] }, context);
  assert.ok(out.includes(kept));
});

test('aucun GO non vérifié ne subsiste, quelle que soit sa formulation', () => {
  for (const ending of ['## Recommandation finale\n**Avis : GO**', '## Recommandation finale\nRecommandation : GO avec négociation.',
    '## Recommandation finale\nL’opération est à lancer : GO.', '## Recommandation finale\n### Avis\n🟢 GO', '## Notre avis\nGO', '## Calendrier\nDécision : GO.']) {
    const input = sample({ frais: 'à confirmer' }).split('## Recommandation finale')[0] + ending;
    const { analysis } = guardMerchantReport(input, { prix_demande: '110000' });
    assert.doesNotMatch(analysis, /\bGO\b|🟢/, ending);
    assert.match(analysis, /🟡 Avis à confirmer —/, ending);
    assert.equal(guardMerchantReport(analysis, { prix_demande: '110000' }).analysis, analysis, ending);
  }
  const refused = sample({ frais: 'à confirmer', avis: '**Avis : PASS** — trop cher.' });
  assert.match(guardMerchantReport(refused, {}).analysis, /\*\*Avis : PASS\*\*/);
});

test('une contradiction dans les hypothèses financières est corrigée sans toucher aux montants', () => {
  const input = sample().replace('## Prix d', '### Hypothèses retenues\n- Aucun DPE fourni, classe actuelle E.\n- Isolation (DPE E) : 8 000 €\n\n## Prix d');
  const out = documentCheck.addDocumentSection(input, { dpe: [dpeD], surfaces: [] }, context);
  assert.doesNotMatch(out, /Aucun DPE fourni/);
  assert.match(out, /- Isolation \(DPE E\) : 8 000 €/);
});

test('plusieurs DPE ou surfaces : rien n’est choisi d’office', () => {
  const out = documentCheck.addDocumentSection(sample(), {
    dpe: [dpeD, { portee: 'logement', classe_energie: 'F' }],
    surfaces: [carrez, { m2: 79, type: 'habitable' }]
  }, context);
  assert.match(out, /classe relevée : D/);
  assert.match(out, /classe relevée : F/);
  assert.match(out, /DPE : rapprochement à confirmer/);
  assert.equal(out.match(/à confirmer : portée non déterminée/g).length, 2);
  assert.doesNotMatch(out, /classe actuelle|Écart de/);
  assert.equal(extractDPE(out), null);
});

test('plusieurs lots : seules des surfaces de même portée sont comparées', () => {
  const lots = [{ name: 'Lot A', m2: '40' }, { name: 'Lot B', m2: '41' }];
  const out = documentCheck.addDocumentSection(sample(), {
    dpe: [dpeD],
    surfaces: [{ lot: 'Lot A', m2: 42, type: 'Carrez' }, carrez]
  }, { ...context, lots });
  assert.match(out, /\(Lot A\) — saisie : 40 m² ; document : 42 m²/);
  assert.match(out, /82,88 m² \(Carrez\) — à confirmer : portée non déterminée/);
  assert.doesNotMatch(out, /saisie : 81 m²/);
  assert.match(out, /DPE : rapprochement à confirmer/);
});

test('des montants du texte non rapprochés interdisent un GO validé', () => {
  for (const avis of ['🟢 GO — Bel emplacement.', '🟡 GO avec négociation — à discuter.', '🟢 Opération recommandée.']) {
    const input = sample({ avis }).replace('Maison à rénover.', 'Avis : GO. La marge atteint environ 45 000 € selon nous.');
    const { analysis, check } = guardMerchantReport(input, { prix_demande: '110000' });
    assert.equal(check.complete, true);
    assert.equal(check.textVerified, false);
    assert.match(analysis, /🟡 Avis à confirmer — des montants cités/);
    assert.doesNotMatch(analysis, /\bGO\b|🟢/);
    assert.equal(guardMerchantReport(analysis, { prix_demande: '110000' }).analysis, analysis);
  }
});

test('signale un relevé impossible sans bloquer', () => {
  const out = documentCheck.addDocumentSection(sample(), null, { surface: '81', documentCount: 2 });
  assert.match(out, /Documents reçus par l’analyse : 2/);
  assert.match(out, /n’a pas abouti/);
  assert.match(out, /État documentaire : non vérifié/);
});
