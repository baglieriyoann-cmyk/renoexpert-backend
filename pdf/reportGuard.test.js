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

test('signale le DPE contredit et l’écart de surface sans remplacer la saisie', () => {
  const facts = {
    dpe: [{ portee: 'logement', classe_energie: 'D', classe_ges: 'D', consommation_kwh_m2_an: 193, emissions_kg_co2_m2_an: 41, date_etablissement: '25/10/2021', valide_jusqu_au: '24/10/2031' }],
    surfaces: [{ m2: 82.88, type: 'Carrez' }]
  };
  const out = documentCheck.addDocumentSection(sample(), facts, { surface: '81', lots: [{ m2: '81' }], documentCount: 1, now: new Date(2026, 11, 30) });
  assert.match(out, /classe actuelle : D \(193 kWh/);
  assert.match(out, /retient la classe E, le document indique D/);
  assert.match(out, /aucun DPE n’a été fourni/);
  assert.match(out, /saisie : 81 m² ; document : 82,88 m² \(Carrez\)/);
  assert.doesNotMatch(out, /PÉRIMÉ/);
  assert.equal(extractDPE(out).current, 'D');
  const { analysis, previous } = documentCheck.takeDocumentSection(out);
  assert.doesNotMatch(analysis, /Contrôle des documents/);
  assert.equal(documentCheck.restoreDocumentSection(analysis, previous), out);
});

test('signale un relevé impossible sans bloquer', () => {
  const out = documentCheck.addDocumentSection(sample(), null, { surface: '81', documentCount: 2 });
  assert.match(out, /Documents reçus par l’analyse : 2/);
  assert.match(out, /n’a pas abouti/);
});
