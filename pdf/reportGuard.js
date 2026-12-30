'use strict';

// Garde-fous du rapport marchand, appliqués au texte lui-même pour que
// l'écran et le PDF disent la même chose :
//   - recalcul des tableaux, ou alerte si le recalcul est impossible ;
//   - aucun « GO » inconditionnel si les chiffres ne le permettent pas.
// Idempotent : on peut le rejouer sur un texte déjà contrôlé.

const { recalculateMerchantFinancials } = require('./financialCheck');
const { insertSection, removeSection } = require('./sections');

const WARNING_TITLE = 'Chiffres à vérifier';
const NEGOTIATION_RE = /n[ée]gociation\s+(?:\S+\s+)?(?:obligatoire|indispensable|imp[ée]rative|n[ée]cessaire)/i;

function euros(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' €';
}

// Première ligne de la section « Recommandation finale »
function findVerdictLine(lines) {
  const start = lines.findIndex(l => /^#{1,3}\s.*(recommandation finale|avis final|conclusion)/i.test(l));
  if (start < 0) return -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2}\s/.test(lines[i])) return -1;
    if (lines[i].trim()) return i;
  }
  return -1;
}

const UNVERIFIED_VERDICT = '🟡 Avis à confirmer';

// Ailleurs que dans la ligne d'avis (synthèse…), un « GO » ne doit pas contredire le verdict retenu
function alignMentions(lines, index, label) {
  return lines.map((line, i) => i === index || line.includes('🔴') ? line
    : line.replace(/(?<!NO )(?<![\wÀ-ÿ])GO(?![\wÀ-ÿ])(\s+avec\s+n[ée]gociation)?/g, (found, conditional) => (conditional && label === 'GO avec négociation' ? found : label)));
}

function applyVerdict(analysis, check, askingPrice) {
  let lines = analysis.split('\n');
  const index = findVerdictLine(lines);
  if (index < 0) return analysis;
  const line = lines[index];
  const plain = line.replace(/[*_#>\[\]]/g, '').replace(/^[^A-Za-zÀ-ÿ]+/, '');
  const unverified = !check.complete || !check.textVerified;
  // Gabarit recopié, ou avis négatif : on n'y touche pas
  if (/\s\/\s/.test(plain.slice(0, 40)) || /^(?:NO GO|PASS)\b/i.test(plain) || line.includes('🔴')) return analysis;
  if (/^Avis à confirmer/i.test(plain)) return alignMentions(lines, index, 'avis à confirmer').join('\n');
  const go = /^GO\b/i.test(plain);
  // Autres formulations favorables : requalifiées seulement si les chiffres ne sont pas vérifiés
  const favorable = /🟢|🟡|🟠/.test(line) || /^(?:Acheter|N[ée]gocier|Favorable|Avis favorable|Bon investissement|Opération recommandée)/i.test(plain);
  if (!go && !(unverified && favorable)) return analysis;
  const conditional = /^GO\s+avec\s+n[ée]gociation/i.test(plain);
  const rest = plain.replace(/^(?:GO(?:\s+avec\s+n[ée]gociation)?|Acheter|N[ée]gocier|Favorable|Avis favorable|Bon investissement|Opération recommandée)/i, '').replace(/^[\s—–:.,\-]+/, '');

  let verdict = null;
  if (!check.complete) {
    verdict = UNVERIFIED_VERDICT + ' — les chiffres de l’opération n’ont pas pu être contrôlés.';
  } else if (!check.textVerified) {
    verdict = UNVERIFIED_VERDICT + ' — des montants cités dans le texte ne concordent pas avec les tableaux ou n’ont pas pu leur être rapprochés.';
  } else if (check.margin <= 0) {
    verdict = UNVERIFIED_VERDICT + ' — la marge brute recalculée est nulle ou négative.';
  } else if (!conditional) {
    const asked = Number(askingPrice) > 0 ? Number(askingPrice) : check.purchase;
    const recommended = check.scenarios.find(s => /recommand/i.test(s.label));
    if (recommended && recommended.purchase < asked - 500) {
      verdict = `🟡 GO avec négociation — prix d’achat à viser : ${euros(recommended.purchase)} (prix demandé : ${euros(asked)}).`;
    } else if (NEGOTIATION_RE.test(analysis)) {
      verdict = '🟡 GO avec négociation — le prix d’achat doit être négocié.';
    }
  }
  if (!verdict) return conditional ? alignMentions(lines, index, 'GO avec négociation').join('\n') : analysis;
  lines[index] = verdict;
  lines = alignMentions(lines, index, verdict.startsWith(UNVERIFIED_VERDICT) ? 'avis à confirmer' : 'GO avec négociation');
  // Le reste de l'ancienne ligne est conservé, sans y laisser un « GO »
  if (rest) lines.splice(index + 1, 0, '', ...alignMentions([rest], -1, verdict.startsWith(UNVERIFIED_VERDICT) ? 'avis à confirmer' : 'GO avec négociation'));
  return lines.join('\n');
}

function guardMerchantReport(markdown, { prix_demande } = {}) {
  const source = removeSection(markdown, WARNING_TITLE);
  const check = recalculateMerchantFinancials(source);
  let analysis = applyVerdict(check.analysis, check, prix_demande);

  let warning = null;
  if (!check.complete) {
    warning = 'Le tableau financier ou les scénarios n’ont pas pu être contrôlés automatiquement. Les montants de ce rapport ne sont pas vérifiés : refaites le calcul avant toute décision ou offre.';
  } else if (!check.textVerified) {
    warning = 'Les tableaux ont été recalculés, mais certains montants cités dans le texte n’ont pas pu être vérifiés. En cas d’écart, les tableaux font foi.';
  }
  if (warning) analysis = insertSection(analysis, WARNING_TITLE, [warning], 0);

  return { analysis, check };
}

module.exports = { guardMerchantReport, WARNING_TITLE };
