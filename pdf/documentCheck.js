'use strict';

// Comparaison entre les documents joints (DPE, mesurage) et le rapport.
// Les valeurs sont relevées par un appel séparé au modèle (EXTRACTION_TOOL),
// puis comparées ici sans rien remplacer des saisies de l'utilisateur.

const { insertSection, removeSection, extractSection } = require('./sections');
const { reconcileWithDocuments } = require('./reconcile');

const SECTION_TITLE = 'Contrôle des documents';

const EXTRACTION_PROMPT = 'Relève uniquement ce qui est écrit dans les documents ci-dessus, avec l’outil fourni : les DPE (diagnostic de performance énergétique) et les surfaces mesurées (loi Carrez, loi Boutin ou surface habitable totale d’un logement). N’estime rien, ne déduis rien : un champ absent du document reste vide, et une liste reste vide si rien n’est trouvé.';

const text = { type: 'string' };
const EXTRACTION_TOOL = {
  name: 'releve_documents',
  description: 'Valeurs relevées dans les documents immobiliers joints',
  input_schema: {
    type: 'object',
    properties: {
      dpe: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            lot: { ...text, description: 'Lot concerné s’il est indiqué' },
            portee: { type: 'string', enum: ['logement', 'immeuble'] },
            classe_energie: { type: 'string', enum: ['A', 'B', 'C', 'D', 'E', 'F', 'G'] },
            classe_ges: { type: 'string', enum: ['A', 'B', 'C', 'D', 'E', 'F', 'G'] },
            consommation_kwh_m2_an: { type: 'number' },
            emissions_kg_co2_m2_an: { type: 'number' },
            date_etablissement: { ...text, description: 'JJ/MM/AAAA' },
            valide_jusqu_au: { ...text, description: 'JJ/MM/AAAA' }
          },
          required: ['portee', 'classe_energie']
        }
      },
      surfaces: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            lot: { ...text, description: 'Lot concerné s’il est indiqué' },
            m2: { type: 'number' },
            type: { type: 'string', enum: ['Carrez', 'Boutin', 'habitable'] }
          },
          required: ['m2', 'type']
        }
      }
    },
    required: ['dpe', 'surfaces']
  }
};

const number = value => String(Math.round(value * 100) / 100).replace('.', ',');

function parseDate(value) {
  const m = String(value || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), 23, 59) : null;
}

function dpeLine(dpe, now) {
  const own = dpe.portee !== 'immeuble';
  let line = own ? '- DPE relevé dans le document joint' : '- DPE de l’immeuble relevé dans le document joint';
  if (dpe.lot) line += ` (${dpe.lot})`;
  line += ` — ${own ? 'classe actuelle' : 'classe'} : ${dpe.classe_energie}`;
  if (dpe.consommation_kwh_m2_an) line += ` (${number(dpe.consommation_kwh_m2_an)} kWh/m²/an)`;
  if (dpe.classe_ges) line += ` ; GES : ${dpe.classe_ges}` + (dpe.emissions_kg_co2_m2_an ? ` (${number(dpe.emissions_kg_co2_m2_an)} kg CO2/m²/an)` : '');
  if (dpe.date_etablissement) line += ` ; établi le ${dpe.date_etablissement}`;
  if (dpe.valide_jusqu_au) {
    const end = parseDate(dpe.valide_jusqu_au);
    line += `, valable jusqu’au ${dpe.valide_jusqu_au}` + (end && end < now ? ' (PÉRIMÉ : à refaire)' : '');
  }
  return line + '.';
}

const validDpe = facts => ((facts && facts.dpe) || []).filter(d => d && /^[A-G]$/.test(d.classe_energie));
const validSurfaces = facts => ((facts && facts.surfaces) || []).filter(s => s && s.m2 > 0);
const unique = list => [...new Map(list.map(item => [JSON.stringify(item), item])).values()];
const sameName = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

const UNVERIFIED = '- **État documentaire : non vérifié.** Vérifiez le DPE et la surface directement sur les pièces.';

// Ne rapproche que des surfaces de même portée
function surfaceLines(surfaces, { surface, lots, lotCount }) {
  const lotList = Array.isArray(lots) ? lots : [];
  const several = lotCount > 1;
  return surfaces.map(s => {
    const measured = `${number(s.m2)} m² (${s.type})`;
    const name = s.lot ? ` (${s.lot})` : '';
    let typed = null;
    let scope = '';
    if (several) {
      const match = s.lot ? lotList.filter(l => sameName(l.name, s.lot)) : [];
      if (match.length === 1 && surfaces.filter(x => sameName(x.lot, s.lot)).length === 1 && Number(match[0].m2) > 0) {
        typed = Number(match[0].m2);
        scope = ` (${match[0].name})`;
      }
    } else if (surfaces.length === 1) {
      const habitable = lotList.length === 1 ? Number(lotList[0].m2) : 0;
      typed = habitable > 0 ? habitable : Number(surface) > 0 ? Number(surface) : null;
      if (typed && !(habitable > 0)) scope = ' (surface totale saisie)';
    }
    if (!typed) return `- Surface mesurée dans le document${name} : ${measured} — à confirmer : portée non déterminée, non comparée à la saisie.`;
    const gap = Math.abs(s.m2 - typed);
    if (gap < 0.5) return `- Surface${scope} : saisie ${number(typed)} m², document ${measured} — concordantes.`;
    return `- **Surface à confirmer**${scope} — saisie : ${number(typed)} m² ; document : ${measured}. Écart de ${number(gap)} m² : la saisie est conservée pour les calculs au m².`;
  });
}

// facts = null : le relevé a échoué. afterRefine : documents ajoutés à un rapport existant
function documentLines(facts, context) {
  const { documentCount, afterRefine, now } = context;
  const lotCount = Number(context.lotCount) || (Array.isArray(context.lots) ? context.lots.length : 0);
  const lines = [`- Documents reçus ${afterRefine ? 'lors de l’affinement' : 'par l’analyse'} : ${documentCount}.`];
  const dpeList = unique(validDpe(facts));
  const surfaces = unique(validSurfaces(facts));
  if (!facts || (afterRefine && !dpeList.length && !surfaces.length)) {
    lines.push(facts ? '- Aucun DPE ni surface n’a été relevé dans les nouveaux documents.' : '- Le relevé automatique n’a pas abouti.');
    if (afterRefine) lines.push('- Le relevé précédent n’est pas repris : il ne portait pas sur ces fichiers.');
    lines.push(UNVERIFIED);
    return lines;
  }
  if (afterRefine) lines.push('- Ce relevé porte uniquement sur les documents ajoutés.');

  const own = dpeList.filter(d => d.portee !== 'immeuble');
  const confirmed = own.length === 1 && lotCount <= 1;
  dpeList.forEach(d => {
    const line = dpeLine(d, now);
    lines.push(confirmed ? line : line.replace('classe actuelle :', 'classe relevée :'));
  });
  if (!dpeList.length) lines.push('- Aucun DPE identifié dans les documents transmis.');
  if (own.length && !confirmed) lines.push('- DPE : rapprochement à confirmer (plusieurs DPE ou plusieurs lots, aucun n’est retenu d’office).');
  if (own.length) lines.push('- Le DPE décrit le bien avant travaux : la classe après rénovation n’est pas connue.');

  return lines.concat(surfaceLines(surfaces, { ...context, lotCount }));
}

// Met le texte en accord avec la section, puis la replace après la synthèse
function placeSection(analysis, lines) {
  const fixed = reconcileWithDocuments(analysis, lines.join('\n'));
  const note = '- Les passages du rapport contraires à ces documents ont été remplacés. Le chiffrage énergétique reste à revoir sur la base des pièces.';
  const body = fixed.changed && !lines.includes(note) ? lines.concat(note) : lines;
  return insertSection(fixed.analysis, SECTION_TITLE, body, 1);
}

function addDocumentSection(markdown, facts, context) {
  return placeSection(removeSection(markdown, SECTION_TITLE), documentLines(facts, { now: new Date(), ...context }));
}

// Pour l'affinement : le modèle réécrit le rapport sans la section, on la replace ensuite
function takeDocumentSection(markdown) {
  return { analysis: removeSection(markdown, SECTION_TITLE), previous: extractSection(markdown, SECTION_TITLE) };
}

function restoreDocumentSection(markdown, previous) {
  const analysis = removeSection(markdown, SECTION_TITLE);
  return previous ? placeSection(analysis, previous.split('\n')) : analysis;
}

module.exports = {
  SECTION_TITLE, EXTRACTION_PROMPT, EXTRACTION_TOOL,
  addDocumentSection, takeDocumentSection, restoreDocumentSection
};
