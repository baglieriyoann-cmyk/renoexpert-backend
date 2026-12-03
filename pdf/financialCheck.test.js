'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recalculateMerchantFinancials } = require('./financialCheck');

function sample(overrides = {}) {
  const values = {
    costsTotal: '450 000 €', gross: '70 000 €', rate: '15,6 %',
    s1Cost: '420 000 €', s1Gross: '100 000 €', s1Rate: '23,8 %',
    s2Cost: '430 000 €', s2Gross: '90 000 €', s2Rate: '20,9 %',
    s3Cost: '460 000 €', s3Gross: '60 000 €', s3Rate: '13,0 %',
    s4Cost: '455 000 €', s4Gross: '65 000 €', s4Rate: '14,3 %',
    ...overrides
  };
  return `## Synthèse exécutive
Coûts totaux : 450 000 €; marge brute : 70 000 € (15,6 %).

## Tableau financier prévisionnel
### Coûts
- Prix achat : 310 000 €
- Frais notaire MB (3%) : 9 300 €
- Travaux matériaux : 53 500 €
- Travaux main d'œuvre : 43 000 €
- Provision ravalement : 6 500 €
- Frais financiers : 14 200 €
- Honoraires : 8 000 €
- Commercialisation : 9 700 €
- TOTAL : ${values.costsTotal}
### Revenus
- Prix de revente estimé (somme des lots du tableau ci-dessus) : 520 000 €
### Marge
- Marge brute : ${values.gross}
- Rentabilité : ${values.rate}

## Prix d'achat à proposer selon la marge visée 💰
| Scénario | Prix d'achat | Coût total | Marge brute | Rentabilité |
|---|---:|---:|---:|---:|
| Offre prudente | 280 000 € | ${values.s1Cost} | ${values.s1Gross} | ${values.s1Rate} |
| Prix cible de négociation | 295 000 € | ${values.s2Cost} | ${values.s2Gross} | ${values.s2Rate} |
| Hypothèse 315 000 € | 315 000 € | ${values.s3Cost} | ${values.s3Gross} | ${values.s3Rate} |
| Plafond arithmétique indicatif | ≈310 777 € | ${values.s4Cost} | ${values.s4Gross} | ${values.s4Rate} |
À 315 000 €, la marge estimée tombe à 60 000 €.`;
}

test('recalcule le total, la marge brute et les taux du tableau financier et des scénarios', () => {
  const result = recalculateMerchantFinancials(sample());
  assert.equal(result.complete, true);
  assert.match(result.analysis, /- TOTAL : 454 200 €/);
  assert.match(result.analysis, /- Marge brute : 65 800 €/);
  assert.match(result.analysis, /- Rentabilité : 14,5 %/);
  assert.match(result.analysis, /\| Offre prudente \| 280 000 € \| 423 300 € \| 96 700 € \| 22,8 % \|/);
  assert.match(result.analysis, /\| Prix cible de négociation \| 295 000 € \| 438 750 € \| 81 250 € \| 18,5 % \|/);
  assert.match(result.analysis, /\| Hypothèse 315 000 € \| 315 000 € \| 459 350 € \| 60 650 € \| 13,2 % \|/);
  assert.match(result.analysis, /\| Plafond arithmétique indicatif \| ≈310 777 € \| 455 000 € \| 65 000 € \| 14,3 % \|/);
  assert.equal(result.analysis.includes('70 000 €'), false);
  assert.match(result.analysis, /Coûts totaux : 454 200 €; marge brute : 65 800 € \(14,5 %\)/);
  assert.match(result.analysis, /À 315 000 €, la marge estimée tombe à 60 650 €/);
});

test('recalcule un scénario sans colonne de coût total', () => {
  const input = sample()
    .replace('| Scénario | Prix d\'achat | Coût total | Marge brute | Rentabilité |', '| Scénario | Prix d\'achat proposé | Marge brute résultante | Rentabilité |')
    .replace('| Offre prudente | 280 000 € | 420 000 € | 100 000 € | 23,8 % |', '| Offre prudente (marge sécurisée) | 280 000 € | 100 000 € | 23,8 % |')
    .replace('| Prix cible de négociation | 295 000 € | 430 000 € | 90 000 € | 20,9 % |', '| Offre réaliste (recommandée) | 295 000 € | 90 000 € | 20,9 % |')
    .replace('| Hypothèse 315 000 € | 315 000 € | 460 000 € | 60 000 € | 13,0 % |', '| Offre plafond (marge minimale acceptable) | 315 000 € | 60 000 € | 13,0 % |')
    .replace('| Plafond arithmétique indicatif | ≈310 777 € | 455 000 € | 65 000 € | 14,3 % |', '');
  const result = recalculateMerchantFinancials(input);
  assert.equal(result.complete, true);
  assert.match(result.analysis, /\| Offre prudente \(marge sécurisée\) \| 280 000 € \| 96 700 € \| 22,8 % \|/);
  assert.match(result.analysis, /\| Offre réaliste \(recommandée\) \| 295 000 € \| 81 250 € \| 18,5 % \|/);
  assert.match(result.analysis, /\| Offre plafond \(marge minimale acceptable\) \| 315 000 € \| 60 650 € \| 13,2 % \|/);
});

test('utilise marge brute divisée par coût total de l’opération', () => {
  const result = recalculateMerchantFinancials(sample());
  assert.equal(result.complete, true);
  assert.match(result.analysis, /Rentabilité : 14,5 %/);
  assert.match(result.analysis, /96 700 € \| 22,8 %/);
});

test('conserve le Markdown inchangé si une donnée de base manque', () => {
  const input = sample().replace('Prix de revente estimé (somme des lots du tableau ci-dessus) : 520 000 €', 'Prix de revente estimé (somme des lots du tableau ci-dessus) : À confirmer');
  const result = recalculateMerchantFinancials(input);
  assert.equal(result.complete, false);
  assert.equal(result.analysis, input);
});

test('conserve le Markdown si le montant du frais notarié ne respecte pas son taux explicite', () => {
  const input = sample().replace('Frais notaire MB (3%) : 9 300 €', 'Frais notaire MB (3%) : 9 500 €');
  const result = recalculateMerchantFinancials(input);
  assert.equal(result.complete, false);
  assert.equal(result.analysis, input);
});

test('accepte un taux notarié explicitement fourni différent de 3 %', () => {
  const input = sample().replace('Frais notaire MB (3%) : 9 300 €', 'Frais notaire MB (5%) : 15 500 €');
  const result = recalculateMerchantFinancials(input);
  assert.equal(result.complete, true);
  assert.match(result.analysis, /- TOTAL : 460 400 €/);
});

test('conserve le Markdown si le coût notarié de référence est absent', () => {
  const input = sample().replace('- Frais notaire MB (3%) : 9 300 €\n', '');
  const result = recalculateMerchantFinancials(input);
  assert.equal(result.complete, false);
  assert.equal(result.analysis, input);
});

test('signale une structure de scénarios non reconnue sans toucher au texte', () => {
  const input = sample().replace('| Scénario | Prix d\'achat | Coût total | Marge brute | Rentabilité |', '| Cas | Prix | Dépenses | Résultat | Taux |');
  const result = recalculateMerchantFinancials(input);
  assert.equal(result.complete, false);
  assert.equal(result.analysis, input);
});