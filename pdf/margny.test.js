'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { guardMerchantReport } = require('./reportGuard');
const { addDocumentSection } = require('./documentCheck');
const { Report, W } = require('./engine');
const { parse } = require('./markdown');
const { report, input, documents } = require('./fixtures/margny');

const run = () => {
  const withDocs = addDocumentSection(report, documents, { surface: '81', lots: [{ name: 'Lot 1', m2: 81 }], documentCount: 1, now: new Date(2026, 11, 30) });
  return guardMerchantReport(withDocs, input);
};

test('tableaux financiers : un seul calcul, avec les montants attendus', () => {
  const { check, analysis } = run();
  assert.strictEqual(check.complete, true, check.reason);
  assert.deepStrictEqual([check.cost, check.revenue, check.margin], [146300, 185000, 38700]);
  assert.strictEqual(check.rate.toFixed(4), '26.4525');
  assert.deepStrictEqual(check.scenarios.map(s => s.margin), [54150, 43850, 38700, 33550]);
  assert.deepStrictEqual(check.scenarios.map(s => s.rate.toFixed(1)), ['41.4', '31.1', '26.5', '22.2']);
  assert.deepStrictEqual(check.thresholds.map(t => t.purchase), [124145, 117637, 118446]);
  assert.strictEqual(check.target.margin, 33700);
  assert.strictEqual(check.target.rate.toFixed(4), '23.0349');
  assert.strictEqual(check.economic.margin, 17500);
  assert.strictEqual(check.economic.rate.toFixed(2), '10.45');
  assert.deepStrictEqual(
    [check.works.materialsEstimate, check.works.labourTheoretical, check.works.totalWithLabour, check.works.materialsRetained, check.works.reserve],
    [17710, 21200, 38910, 20000, 2290]);
  assert.doesNotMatch(analysis, /28 000|16 %|117 000|~15 %|2 % du prix|Commercialisation \(3 %\)|ne serait pas rentable/);
  assert.match(analysis, /Marge brute prévisionnelle : 38 700 €/);
  assert.match(analysis, /la marge resterait positive : 17 500 €/);
});

test('rejouer le contrôle (PDF) donne le même texte', () => {
  const first = run().analysis;
  assert.strictEqual(guardMerchantReport(first, input).analysis, first);
});

test('DPE, surfaces et assainissement : le document fait foi sans devenir un acquis après travaux', () => {
  const { analysis } = run();
  assert.match(analysis, /classe actuelle : D \(193 kWh\/m²\/an\) ; GES : D .*25\/10\/2021/);
  assert.match(analysis, /saisie : 81 m² ; document : 82,88 m²/);
  assert.match(analysis, /Écart de 1,88 m²/);
  assert.match(analysis, /ÉCHUE/);
  assert.match(analysis, /surface saisie : 81 m² \(document : 82,88 m²\)/);
  assert.doesNotMatch(analysis, /DPE amélioré|lève tout risque|D→C|classe E\./);
  assert.match(analysis, /objectif non vérifié/);
  assert.strictEqual((analysis.match(/DPE avant travaux \(document joint\)/g) || []).length <= 1, true);
});

test('détail par lot à 7 colonnes : rendu en fiches, jamais en colonnes étroites', () => {
  const r = new Report({ title: 't' });
  const lots = parse(report).find(b => b.type === 'table' && b.header.length === 7);
  assert.strictEqual(r.tableMeasure(lots.header, lots.rows).layout, null);
});

test('la hauteur d’une ligne en gras couvre le texte réellement dessiné', () => {
  const r = new Report({ title: 't' });
  const works = parse(report).find(b => b.type === 'table' && b.header.length === 4);
  const { layout, model, rowHs } = r.tableMeasure(works.header, works.rows);
  assert.ok(layout.widths.reduce((a, b) => a + b, 0) <= W + 0.5);
  model.body.forEach((cells, i) => {
    const width = layout.widths[0] - layout.pad * 2;
    const text = model.bodyText[i][0];
    assert.ok(rowHs[i] >= r.measure(text, { font: 'M', size: layout.size, width, lineGap: 1.5 }) + 12, text);
  });
});

test('autres formulations d’une classe énergétique contraire au document', () => {
  for (const phrase of ['Performance énergétique : E.', 'Le bien est classé en catégorie F.', 'Bilan énergétique de classe E.']) {
    const out = addDocumentSection(`## Analyse du bien\n${phrase}\n`, documents, { surface: '81', documentCount: 1 });
    assert.ok(!out.includes(phrase), phrase);
  }
});

test('assainissement : visite, certificat et échéance restent distincts', () => {
  assert.match(run().analysis, /réalisé le 25\/10\/2021, certificat délivré le 26\/10\/2021, validité annoncée jusqu’au 26\/10\/2026 \(ÉCHUE/);
});

test('les constats des diagnostics sont repris, et ce qui n’est pas chiffré est signalé', () => {
  const { analysis } = run();
  assert.match(analysis, /Diagnostic Gaz .*A2/);
  assert.match(analysis, /Diagnostic Amiante .*parties communes/);
  assert.match(analysis, /aucun poste « gaz »/);
  assert.doesNotMatch(analysis, /aucun poste « électricité »/);
  assert.match(analysis, /amélioration de la classe D n’est pas étayée/);
});

test('coût par lot en matériaux seuls et réserves jointes à l’avis, sans doublon', () => {
  const once = run().analysis;
  const twice = guardMerchantReport(once, input).analysis;
  assert.strictEqual(twice, once);
  assert.match(once, /Coût travaux lot \(matériaux seuls\)/);
  assert.match(once, /estimation des travaux est de 38 910 €/);
  assert.strictEqual(once.match(/### Réserves avant décision/g).length, 1);
  assert.match(once, /Réparation gaz non chiffrée/);
});

test('colonne « Total coûts », calendrier et rappels DPE : contrôle complet, textes intacts', () => {
  const auto = require('./fixtures/autoRenovation');
  const facts = { dpe: documents.dpe, surfaces: [] };
  const { analysis, check } = guardMerchantReport(addDocumentSection(auto.report, facts, { surface: '81', documentCount: 1 }), auto.input);
  assert.strictEqual(check.complete, true, check.reason);
  assert.strictEqual(check.textVerified, true);
  assert.match(analysis, /\| DPE post-travaux pour valoriser la classe C[^|]*\| Mois 7-8 \|/);
  assert.match(analysis, /La classe actuelle est D \(193 kWh\/m²\/an\)\. La classe après travaux est un objectif non vérifié\./);
  assert.match(analysis, /absence de DPE collectif\. Des charges/);
  assert.doesNotMatch(analysis, /DPE avant travaux \(document joint\)|Au-delà de 115 000|pas viable/);
  assert.match(analysis, /### 🟡 GO avec négociation/i);
  assert.doesNotMatch(analysis, /### (?:🟡 )?avis/);
});

test('un verdict non vérifié garde sa majuscule dans un titre avec pastille', () => {
  const { analysis } = guardMerchantReport('## Synthèse\nTexte.\n\n## Recommandation finale\n🟡 GO — oui.\n\n### 🟡 GO AVEC NÉGOCIATION\n');
  assert.match(analysis, /### 🟡 Avis à confirmer/);
});
