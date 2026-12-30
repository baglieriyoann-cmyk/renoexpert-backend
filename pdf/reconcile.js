'use strict';

// Remplace, dans le texte du rapport, les passages contraires aux documents joints.
// La section « Contrôle des documents » fait foi : elle doit être retirée du texte
// avant l'appel et passée en second argument. Les saisies ne sont jamais modifiées.

const ABSENCE_DPE = /aucun(?:e)?\s+(?:DPE|diagnostic (?:de performance|énergétique))[^.\n)]{0,40}(?:fourni|transmis|joint|communiqué|disponible)|(?:pas|absence)\s+de\s+DPE|en l[’']absence (?:de|d[’']un) DPE|DPE\s+(?:non\s+(?:fourni|transmis|communiqué|disponible)|absent|manquant|estimé)/i;
const ABSENCE_DOCUMENT = /aucun document(?:\s+n[’']a été)?\s+(?:fourni|transmis|joint|communiqué)/i;
const ABSENCE_MESURAGE = /aucun(?:e)?\s+(?:mesurage|certificat (?:loi )?Carrez|attestation de surface)[^.\n)]{0,40}(?:fourni|transmis|joint|communiqué|disponible)/i;
const ORDER_DPE = /(?:faire réaliser|réaliser|commander|faire établir|obtenir)[^.]{0,30}\bDPE\b/i;
const AFTER_WORKS = /apr[eè]s\s+(?:les\s+|la\s+)?(?:travaux|rénovation)|post[- ](?:travaux|rénovation)/i;
const OTHER_DPE = /DPE\s+(?:collectif|global|d[’']immeuble|de l[’']immeuble|post[- ]?travaux|après travaux)/i;
const CLASS_AFTER_WORKS = /(?:classe|DPE)\s*:?\s*[A-G](?![\wÀ-ÿ'’])[^.;]{0,30}(?:apr[eè]s\s+(?:les\s+|la\s+)?(?:travaux|rénovation)|post[- ](?:travaux|rénovation))|(?:apr[eè]s\s+(?:les\s+|la\s+)?(?:travaux|rénovation)|post[- ](?:travaux|rénovation))[^.;]{0,30}(?:classe|DPE)\s*:?\s*[A-G](?![\wÀ-ÿ'’])/i;
const ALREADY_CAUTIOUS = /non vérifié|pas connue|inconnue|à calculer|objectif/i;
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
  /(?<![\wÀ-ÿ])([A-G])\s*(?:→|->|=>|➜)\s*[A-G](?![\wÀ-ÿ'’])/g,
  /(?:[Pp]erformance|[Bb]ilan)\s+énergétique\s*(?:\*\*)?\s*(?::|=|est\s+(?:de\s+)?|de\s+|en\s+)\s*(?:\*\*)?(?:classe\s+|lettre\s+)?([A-G])(?![\wÀ-ÿ'’])/g,
  /[Cc]lass[ée]e?\s+(?:en\s+)?(?:catégorie|lettre)\s+([A-G])(?![\wÀ-ÿ'’])/g
];

const RETAINED_SURFACE = /surface(?:\s+(?:habitable|Carrez|totale))?\s+retenue\s*(?:est\s+de\s+|de\s+|:\s*)?(\d+(?:,\d+)?)\s*m²/gi;
const UNPROVEN = 'objectif non vérifié';

// Une classe meilleure que celle du document n'est qu'un objectif tant qu'aucun calcul ne la prouve
function labelGoals(sentence, current, inTable) {
  if (!/\bDPE\b|[ée]nerg|[ée]tiquette|class|rénov/i.test(sentence) || /interdi|loi |réglement|location/i.test(sentence) || sentence.includes(UNPROVEN)) return sentence;
  const better = letter => letter < current;
  let text = sentence.replace(/DPE(?:\s+après\s+travaux)?\s+amélioré/gi, 'DPE après travaux à calculer');
  text = text.replace(/(?<![\wÀ-ÿ])([A-G])\s*(?:→|->|=>|➜)\s*([A-G])(?![\wÀ-ÿ'’])(?:,?\s+non vérifiée?(?![\wÀ-ÿ]))?/g,
    (found, from, to) => (better(to) ? `${from} actuel → ${to}, ${UNPROVEN}` : found));
  if (text.includes(UNPROVEN)) return text;
  const target = /((?:[Cc]lasses?|DPE)\s*:?\s*|(?:vers|en)\s+(?:(?:la\s+)?classe\s+)?)([A-C])((?:\s+ou\s+[A-C])?)(?![\wÀ-ÿ'’])/;
  const m = text.match(target);
  if (!m || !better(m[2])) return text;
  // Dans un tableau, on ne remplace jamais le contenu d’une case : on le qualifie seulement
  if (!inTable && /lève|garanti|assure|sécurise|valoris|permettra|passera|sera (?:classé|en)/i.test(text) && !/€|\|/.test(text)) {
    return `Le passage en classe ${m[2]} reste un ${UNPROVEN} : aucun calcul de DPE ne porte sur les travaux chiffrés.`;
  }
  // Déjà présentée comme un but : rien à ajouter
  if (/objectif|cible|vis(?:é|ée|er)(?![\wÀ-ÿ])|atteindre|pour (?:passer|gagner)|passer en|gagner|passage|suppose|souhait|espér/i.test(text)) return text;
  return text.replace(target, found => `${found} (${UNPROVEN})`);
}

// La puce et le libellé en gras restent en place quand la phrase est réécrite
function labelLine(line, current) {
  const prefix = line.match(/^\s*(?:#{1,6}\s+|(?:[-*+•]|\d+[.)])\s+)?(?:\*\*(?![^*]*(?:[Cc]lasse\s+[A-G]|→))[^*]+\*\*\s*:\s*)?/)[0];
  let rewritten = false;
  const sentences = [];
  for (const sentence of line.slice(prefix.length).split(/(?<=[.!?;])\s+/)) {
    const next = labelGoals(sentence, current);
    // La même réserve n'est pas répétée juste après la phrase de remplacement
    if (rewritten && /^\**Toute classe après travaux\b.*non vérifié/.test(next)) continue;
    rewritten = rewritten || next.startsWith('Le passage en classe ');
    sentences.push(next);
  }
  return prefix.replace(/DPE amélioré(?![\wÀ-ÿ])/, 'DPE après travaux à calculer') + sentences.join(' ');
}

function readSection(section) {
  const lines = String(section || '').split('\n');
  const individual = lines.filter(l => /DPE relevé dans le document joint/.test(l));
  const classes = individual.map(l => (l.match(/classe (?:actuelle|relevée) : ([A-G])\b/) || [])[1]).filter(Boolean);
  const confirmed = lines.map(l => (l.match(/classe actuelle : ([A-G])\b/) || [])[1]).filter(Boolean);
  return {
    classes,
    confirmed: confirmed.length === 1 ? confirmed[0] : null,
    buildingOnly: !classes.length && lines.some(l => /DPE de l’immeuble relevé/.test(l)),
    surfaces: lines.some(l => /m² \((?:Carrez|Boutin|habitable)\)/.test(l)),
    gap: (lines.join('\n').match(/saisie : ([\d,]+) m² ; document : ([\d,]+) m²/) || null)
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

  if (hasDpe && OTHER_DPE.test(sentence) && !claims.length) return null;
  if (hasDpe && (ABSENCE_DPE.test(sentence) || ABSENCE_DOCUMENT.test(sentence) || ORDER_DPE.test(sentence) && !/apr[eè]s|nouveau/i.test(sentence))) return known;
  if (claims.some(c => !allowed.includes(c))) return known;
  // Une phrase qui dit déjà que la classe après travaux est inconnue reste telle quelle
  if (claims.length && CLASS_AFTER_WORKS.test(sentence) && !ALREADY_CAUTIOUS.test(sentence)) return known;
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

function fixLine(line, state, seen = new Set()) {
  if (line.includes('|')) return fixRow(line, state);
  const heading = /^\s*#/.test(line);
  // Puce, titre, libellé en gras et avis (GO / PASS) restent en place
  const prefix = line.match(/^\s*(?:#{1,6}\s+|(?:[-*+•]|\d+[.)])\s+)?(?:[🟢🟡🔴🟠]\s*)?(?:(?:NO GO|GO(?: avec négociation)?|PASS)\s*[—–:-]\s*)?/u)[0];
  let changed = false;
  const sentences = [];
  for (const sentence of line.slice(prefix.length).split(/(?<=[.!?;])\s+/)) {
    const next = replacement(sentence, state);
    if (next === null) { sentences.push(sentence); continue; }
    changed = true;
    const text = next + (/€/.test(sentence) ? ' Le chiffrage énergétique associé est à revoir.' : '');
    // Une même mise au point n'est écrite qu'une fois dans le rapport
    if (seen.has(next) && !heading) continue;
    seen.add(next);
    sentences.push(text);
  }
  if (!changed) return line;
  return sentences.length ? prefix + sentences.join(' ') : null;
}

function reconcileWithDocuments(analysis, section) {
  const state = readSection(section);
  let changed = false;
  let financial = false;
  const seen = new Set();
  const finish = line => {
    let next = line;
    if (state.confirmed && !/^\s*#/.test(next)) {
      next = next.includes('|')
        ? next.split('|').map(cell => labelGoals(cell, state.confirmed, true)).join('|')
        : labelLine(next, state.confirmed);
    }
    if (state.gap) {
      const [, typed, measured] = state.gap;
      next = next.replace(RETAINED_SURFACE, (found, value) => (value === typed ? found : `surface saisie : ${typed} m² (document : ${measured} m²)`));
    }
    if (next !== line) changed = true;
    return next;
  };
  const lines = String(analysis).split('\n').map(line => {
    // Dans les parties financières, tableaux et lignes de montants sont laissés au contrôle financier
    if (/^##\s/.test(line)) financial = /tableau financier|bilan financier|prix d.?achat|sc[ée]nario/i.test(line);
    if (financial && (line.includes('|') || /:[^:]*\d\s*(?:€|%)/.test(line))) return line;
    const next = fixLine(line, state, seen);
    if (next !== line) changed = true;
    return next === null ? null : finish(next);
  }).filter(line => line !== null);
  return { analysis: lines.join('\n'), changed };
}

module.exports = { reconcileWithDocuments };
