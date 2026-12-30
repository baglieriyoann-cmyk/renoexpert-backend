'use strict';

// Remplace, dans le texte du rapport, les passages contraires aux documents joints.
// La section « Contrôle des documents » fait foi : elle doit être retirée du texte
// avant l'appel et passée en second argument. Les saisies ne sont jamais modifiées.

const ABSENCE_DPE = /aucun(?:e)?\s+(?:DPE|diagnostic (?:de performance|énergétique))[^.\n)]{0,40}(?:fourni|transmis|joint|communiqué|disponible)|(?:pas|absence)\s+de\s+DPE|en l[’']absence (?:de|d[’']un) DPE|DPE\s+(?:non\s+(?:fourni|transmis|communiqué|disponible)|absent|manquant|estimé)/i;
const ABSENCE_DOCUMENT = /aucun document(?:\s+n[’']a été)?\s+(?:fourni|transmis|joint|communiqué)/i;
const ABSENCE_MESURAGE = /aucun(?:e)?\s+(?:mesurage|certificat (?:loi )?Carrez|attestation de surface)[^.\n)]{0,40}(?:fourni|transmis|joint|communiqué|disponible)/i;
const ORDER_DPE = /(?:faire réaliser|réaliser|commander|faire établir|obtenir)[^.]{0,30}\bDPE\b/i;
const AFTER_WORKS = /apr[eè]s\s+(?:les\s+|la\s+)?(?:travaux|rénovation)|post[- ](?:travaux|rénovation)/i;
// Classe annoncée comme un objectif : ce n'est pas une affirmation sur le bien
const GOALS = [
  /(?:[Oo]bjectif|[Cc]ible|[Vv]is(?:é|ée|er)|[Aa]tteindre|[Ee]spér|[Ss]ouhait)[^.,;→]{0,30}?(?:[Cc]lasse|DPE)\s*:?\s*[A-G](?![\wÀ-ÿ])/g,
  /(?:[Cc]lasse|DPE)\s*:?\s*[A-G]\s+(?:visée?|cible)/g,
  // « passer en classe C », « gagner la classe B », « passage de la classe D à la classe B » : seule la cible est ôtée
  /((?:[Pp]asser|[Pp]assage|[Mm]onter|[Aa]mener|[Pp]orter)[^.;]*?)\s(?:en|à la|vers la)\s+[Cc]lasse\s+[A-G](?![\wÀ-ÿ])/g,
  /([Gg]agner)\s+(?:la\s+)?[Cc]lasse\s+[A-G](?![\wÀ-ÿ])/g,
  // Rappel de la réglementation, ou « de classe A » au sens de prestige
  /[Cc]lasses?\s+[A-G](?=\s+(?:sera|seront|est|sont)\s+(?:interdite?s?|concernée?s?))/g,
  /(?<=(?:Maison|Appartement|Bien|Résidence) )de classe A(?![\wÀ-ÿ])/g
];

// Sans indicateur « i » : la classe est toujours une majuscule
const CLAIMS = [
  /(?:\bDPE\b|[Cc]lass[ée]e?(?:\s+(?:actuelle|énergétique|énergie|estimée|DPE))*|[ÉEé]tiquette(?:\s+énergie)?)\s*(?:\*\*)?\s*(?:actuel(?:le)?\s*)?(?:est\s+|de\s+|en\s+|[:=]\s*)?(?:\*\*)?\s*(?:classe\s+)?(?:\*\*)?([A-G])(?![\wÀ-ÿ'’])/g,
  /(?<![\wÀ-ÿ])([A-G])\s*(?:→|->|=>|➜)\s*[A-G](?![\wÀ-ÿ'’])/g
];

function readSection(section) {
  const lines = String(section || '').split('\n');
  const individual = lines.filter(l => /DPE relevé dans le document joint/.test(l));
  const classes = individual.map(l => (l.match(/classe (?:actuelle|relevée) : ([A-G])\b/) || [])[1]).filter(Boolean);
  const confirmed = lines.map(l => (l.match(/classe actuelle : ([A-G])\b/) || [])[1]).filter(Boolean);
  return {
    classes,
    confirmed: confirmed.length === 1 ? confirmed[0] : null,
    buildingOnly: !classes.length && lines.some(l => /DPE de l’immeuble relevé/.test(l)),
    surfaces: lines.some(l => /m² \((?:Carrez|Boutin|habitable)\)/.test(l))
  };
}

function claimedClasses(sentence) {
  if (!/\bDPE\b|[ée]nerg|[ée]tiquette|passoire|class[ée]/i.test(sentence)) return [];
  const found = [];
  for (const re of CLAIMS) {
    for (const m of sentence.matchAll(re)) {
      if (!/\bGES\b[^.;]{0,15}$/.test(sentence.slice(0, m.index))) found.push(m[1]);
    }
  }
  return found;
}

// Texte de remplacement d'une phrase, ou null si elle ne contredit rien
function replacement(sentence, state) {
  const hasDpe = state.classes.length > 0;
  const known = state.confirmed
    ? `DPE avant travaux (document joint) : classe ${state.confirmed}. La classe après rénovation n’est pas connue.`
    : 'DPE : voir « Contrôle des documents » (rapprochement à confirmer).';
  const claims = hasDpe ? claimedClasses(GOALS.reduce((text, re) => text.replace(re, (found, kept) => (typeof kept === 'string' ? kept : '')), sentence)) : [];
  const allowed = state.confirmed ? [state.confirmed] : state.classes;

  if (hasDpe && (ABSENCE_DPE.test(sentence) || ABSENCE_DOCUMENT.test(sentence) || ORDER_DPE.test(sentence) && !/apr[eè]s|nouveau/i.test(sentence))) return known;
  if (claims.some(c => !allowed.includes(c))) return known;
  if (claims.length && AFTER_WORKS.test(sentence)) return known;
  if (state.buildingOnly && ABSENCE_DOCUMENT.test(sentence)) return 'Seul un DPE d’immeuble figure dans les documents (voir « Contrôle des documents »).';
  if (state.surfaces && ABSENCE_MESURAGE.test(sentence)) return 'Surface mesurée : voir « Contrôle des documents ».';
  return null;
}

function fixRow(line, state) {
  if (!/\bDPE\b|[ée]nerg|[ée]tiquette/i.test(line) || !state.classes.length) return line;
  return line.split('|').map(cell => {
    if (ABSENCE_DPE.test(cell) || ABSENCE_DOCUMENT.test(cell)) return ' voir « Contrôle des documents » ';
    const single = cell.match(/^\s*\**([A-G])\**\s*(?:\([^)]*\))?\s*$/);
    if (single && state.confirmed && single[1] !== state.confirmed) return ` ${state.confirmed} (document joint) `;
    return cell;
  }).join('|');
}

function fixLine(line, state) {
  if (line.includes('|')) return fixRow(line, state);
  // Puce, titre, libellé en gras et avis (GO / PASS) restent en place
  const prefix = line.match(/^\s*(?:#{1,6}\s+|(?:[-*+•]|\d+[.)])\s+)?(?:[🟢🟡🔴🟠]\s*)?(?:(?:NO GO|GO(?: avec négociation)?|PASS)\s*[—–:-]\s*)?/u)[0];
  let changed = false;
  const sentences = [];
  for (const sentence of line.slice(prefix.length).split(/(?<=[.!?;])\s+/)) {
    const next = replacement(sentence, state);
    if (next === null) { sentences.push(sentence); continue; }
    changed = true;
    const text = next + (/€/.test(sentence) ? ' Le chiffrage énergétique associé est à revoir.' : '');
    if (!sentences.includes(text)) sentences.push(text);
  }
  return changed ? prefix + sentences.join(' ') : line;
}

function reconcileWithDocuments(analysis, section) {
  const state = readSection(section);
  let changed = false;
  let financial = false;
  const lines = String(analysis).split('\n').map(line => {
    // Dans les parties financières, tableaux et lignes de montants sont laissés au contrôle financier
    if (/^##\s/.test(line)) financial = /tableau financier|bilan financier|prix d.?achat|sc[ée]nario/i.test(line);
    if (financial && (line.includes('|') || /:[^:]*\d\s*(?:€|%)/.test(line))) return line;
    const next = fixLine(line, state);
    if (next !== line) changed = true;
    return next;
  });
  return { analysis: lines.join('\n'), changed };
}

module.exports = { reconcileWithDocuments };
