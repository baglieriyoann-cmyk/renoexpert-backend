'use strict';

// Garde-fous du rapport marchand, appliqués au texte lui-même pour que
// l'écran et le PDF disent la même chose :
//   - recalcul des tableaux, ou alerte si le recalcul est impossible ;
//   - aucun « GO » inconditionnel si les chiffres ne le permettent pas.
// Idempotent : on peut le rejouer sur un texte déjà contrôlé.

const { recalculateMerchantFinancials } = require('./financialCheck');
const { insertSection, removeSection } = require('./sections');
const { flagExpired } = require('./expiry');

const WARNING_TITLE = 'Chiffres à vérifier';
const NEGOTIATION_RE = /n[ée]gociation\s+(?:\S+\s+)?(?:obligatoire|indispensable|imp[ée]rative|n[ée]cessaire)/i;

function euros(value) {
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' €';
}

// Titre de la section d'avis, et première ligne de texte qui le suit (hors sous-titres)
function findVerdict(lines) {
  const start = lines.findIndex(l => /^#{1,3}\s.*(recommandation|conclusion|avis|verdict)/i.test(l) && !/v[ée]rifier/i.test(l));
  if (start < 0) return { start, index: -1 };
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2}\s/.test(lines[i])) break;
    if (lines[i].trim() && !/^#/.test(lines[i])) return { start, index: i };
  }
  return { start, index: -1 };
}

const UNVERIFIED_VERDICT = '🟡 Avis à confirmer';

// Ailleurs que dans la ligne d'avis (synthèse…), un « GO » ne doit pas contredire le verdict retenu
function alignMentions(lines, index, label) {
  return lines.map((line, i) => i === index || line.includes('🔴') ? line
    : line.replace(/(?<!NO )(?<![\wÀ-ÿ])GO(?![\wÀ-ÿ])(\s+(?:avec|AVEC|Avec)\s+(?:n[ée]gociation|N[ÉE]GOCIATION|N[ée]gociation))?/g, (found, conditional, offset, text) => {
      if (conditional && label === 'GO avec négociation') return found;
      // En début de titre ou de ligne, le libellé garde sa majuscule
      return /^[^A-Za-zÀ-ÿ0-9]*$/.test(text.slice(0, offset)) ? label.charAt(0).toUpperCase() + label.slice(1) : label;
    }));
}

function applyVerdict(analysis, check, askingPrice) {
  let lines = analysis.split('\n');
  const unverified = !check.complete || !check.textVerified;
  let { start, index } = findVerdict(lines);
  const line = index < 0 ? '' : lines[index];
  const plain = line.replace(/[*_#>\[\]]/g, '').replace(/^[^A-Za-zÀ-ÿ]+/, '')
    .replace(/^(?:Avis(?: final)?|Recommandation(?: finale)?|Verdict|Conclusion)\s*:\s*/i, '');
  const template = /\s\/\s/.test(plain.slice(0, 40));
  // Un avis négatif reste tel quel
  if (!template && (/^(?:NO GO|PASS)\b/i.test(plain) || line.includes('🔴'))) return analysis;
  if (/^Avis à confirmer/i.test(plain)) return alignMentions(lines, index, 'avis à confirmer').join('\n');

  const go = !template && /(?<!NO )(?<![\wÀ-ÿ])GO(?![\wÀ-ÿ])/.test(plain);
  const conditional = go && /GO\s+avec\s+n[ée]gociation/i.test(plain);
  const favorable = !template && (/🟢|🟡|🟠/.test(line) || /^(?:Acheter|N[ée]gocier|Favorable|Avis favorable|Bon investissement|Opération recommandée)/i.test(plain));

  let verdict = null;
  if (!check.complete) {
    verdict = UNVERIFIED_VERDICT + ' — les chiffres de l’opération n’ont pas pu être contrôlés.';
  } else if (!check.textVerified) {
    verdict = UNVERIFIED_VERDICT + ' — des montants cités dans le texte ne concordent pas avec les tableaux ou n’ont pas pu leur être rapprochés.';
  } else if (go && check.margin <= 0) {
    verdict = UNVERIFIED_VERDICT + ' — la marge brute recalculée est nulle ou négative.';
  } else if (go && !conditional) {
    const asked = Number(askingPrice) > 0 ? Number(askingPrice) : check.purchase;
    const recommended = check.scenarios.find(s => /recommand/i.test(s.label));
    if (recommended && recommended.purchase < asked - 500) {
      verdict = `🟡 GO avec négociation — prix d’achat à viser : ${euros(recommended.purchase)} (prix demandé : ${euros(asked)}).`;
    } else if (NEGOTIATION_RE.test(analysis)) {
      verdict = '🟡 GO avec négociation — le prix d’achat doit être négocié.';
    }
  }
  if (!verdict) return conditional ? alignMentions(lines, index, 'GO avec négociation').join('\n') : analysis;

  const label = verdict.startsWith(UNVERIFIED_VERDICT) ? 'avis à confirmer' : 'GO avec négociation';
  // La ligne d'avis reconnue est remplacée ; sinon le verdict est ajouté sans rien effacer
  if (go || favorable) {
    const rest = plain.replace(/^(?:GO(?:\s+avec\s+n[ée]gociation)?|Acheter|N[ée]gocier|Favorable|Avis favorable|Bon investissement|Opération recommandée)/i, '').replace(/^[\s—–:.,\-]+/, '');
    lines.splice(index, 1, verdict, ...(rest ? ['', ...alignMentions([rest], -1, label)] : []));
  } else if (start >= 0) {
    index = start + 1;
    lines.splice(index, 0, verdict, '');
  } else {
    lines.push('', '## Recommandation finale', verdict);
    index = lines.length - 1;
  }
  return alignMentions(lines, index, label).join('\n');
}

const RESERVES_TITLE = '### Réserves avant décision';
const LOT_NOTE = 'Coût des lots : matériaux seuls.';

function removeReserves(markdown) {
  const lines = String(markdown == null ? '' : markdown).split('\n');
  const start = lines.findIndex(l => l.trim() === RESERVES_TITLE);
  if (start < 0) return lines.join('\n');
  let end = start + 1;
  while (end < lines.length && !/^#{1,3}\s/.test(lines[end])) end++;
  // Inverse exact de l’insertion : la ligne vide ajoutée part avec le bloc
  while (!lines[end - 1].trim()) end--;
  const from = start > 0 && !lines[start - 1].trim() ? start - 1 : start;
  lines.splice(from, end - from);
  return lines.join('\n');
}

// Quand la main-d'œuvre n'est pas payée, le coût par lot ne couvre que les matériaux
function labelLotCosts(analysis, works) {
  if (works.labourPaid || !(works.labourTheoretical > 0) || works.totalWithLabour == null) return analysis;
  const lines = analysis.split('\n');
  const header = lines.findIndex(l => /^\s*\|\s*\**Lot\b.*Co[ûu]t travaux/i.test(l));
  if (header < 0) return analysis;
  if (!/matériaux seuls/i.test(lines[header])) lines[header] = lines[header].replace(/Co[ûu]t travaux(?: lot)?/i, found => found + ' (matériaux seuls)');
  if (!analysis.includes(LOT_NOTE)) {
    let end = header;
    while (end < lines.length && lines[end].includes('|')) end++;
    lines.splice(end, 0, '', `${LOT_NOTE} Avec la main-d’œuvre théorique, l’estimation des travaux est de ${euros(works.totalWithLabour)} (matériaux ${euros(works.materialsEstimate)} et main-d’œuvre ${euros(works.labourTheoretical)}).`);
  }
  return lines.join('\n');
}

// Un calcul juste ne prouve pas ses hypothèses : ce qui reste à confirmer accompagne l'avis
function addReserves(analysis, check, sanitationExpiredOn) {
  const has = re => check.costLabels.some(label => re.test(label));
  const list = [`- Revente de ${euros(check.revenue)} : estimation à étayer par des ventes comparables récentes.`,
    '- Coûts : montants estimés, à confirmer par des devis et une offre de financement.'];
  if (sanitationExpiredOn) list.push(`- Assainissement : validité du contrôle dépassée depuis le ${sanitationExpiredOn}, à renouveler ou à faire confirmer.`);
  if (/aucun poste « gaz »/.test(analysis)) list.push('- Réparation gaz non chiffrée : elle n’est pas déduite de la marge.');
  if (!has(/imp[ôo]t|\bTVA\b|fiscal/i)) list.push('- Fiscalité (TVA sur marge, impôt sur les bénéfices) non comprise : la marge affichée est avant impôt.');
  if (!has(/copropri|fonci|assurance|d[ée]tention|charges/i)) list.push('- Charges de détention (copropriété, taxe foncière, assurance, énergie) non comprises.');
  const gap = analysis.match(/saisie : ([\d,]+) m² ; document : ([\d,]+) m²/);
  if (gap && new RegExp('(?:\\bsur|×)\\s*' + gap[2] + '\\s*m²|' + gap[2] + '\\s*m²[^.\\n=]{0,20}(?:×|=\\s*~?\\s*\\d)', 'i').test(analysis)) {
    list.push(`- Surface : un calcul du rapport utilise ${gap[2]} m² (document) au lieu des ${gap[1]} m² saisis : à trancher avant de retenir le prix de revente.`);
  }
  const lines = analysis.split('\n');
  const start = lines.findIndex(l => /^#{1,2}\s.*(recommandation|conclusion|avis|verdict)/i.test(l) && !/v[ée]rifier/i.test(l));
  if (start < 0) return analysis;
  let end = start + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
  while (!lines[end - 1].trim()) end--;
  lines.splice(end, 0, '', RESERVES_TITLE, '', ...list);
  return lines.join('\n');
}

function guardMerchantReport(markdown, { prix_demande, prix_revente_vise, now } = {}) {
  // Lignes réduites à une puce vide : elles s’imprimeraient comme un tiret isolé
  const cleaned = String(markdown == null ? '' : markdown).split('\n').filter(l => !/^\s*[-*+•]\s*$/.test(l)).join('\n')
    .replace(/non vérifié(?:[ ,]+non vérifié)+(?![\wÀ-ÿ])/g, 'non vérifié');
  const dated = flagExpired(removeReserves(removeSection(cleaned, WARNING_TITLE)), now);
  const source = dated.analysis;
  const check = recalculateMerchantFinancials(source, { prix_demande, prix_revente_vise });
  let analysis = applyVerdict(check.analysis, check, prix_demande);

  if (check.complete) analysis = addReserves(labelLotCosts(analysis, check.works), check, dated.sanitationExpiredOn);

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
