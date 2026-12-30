'use strict';

// Comparaison entre les documents joints (DPE, mesurage) et le rapport.
// Les valeurs sont relevées par un appel séparé au modèle (EXTRACTION_TOOL),
// puis comparées ici sans rien remplacer des saisies de l'utilisateur.

const { insertSection, removeSection, extractSection } = require('./sections');
const { extractDPE } = require('./core');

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

// facts = null : le relevé a échoué
function documentLines(facts, { analysis, surface, lots, documentCount, now }) {
  const lines = [`- Documents reçus par l’analyse : ${documentCount}.`];
  if (!facts) {
    lines.push('- Le relevé automatique n’a pas abouti : vérifiez le DPE et la surface directement sur les pièces.');
    return lines;
  }
  const dpeList = Array.isArray(facts.dpe) ? facts.dpe.filter(d => d && /^[A-G]$/.test(d.classe_energie)) : [];
  const surfaces = Array.isArray(facts.surfaces) ? facts.surfaces.filter(s => s && s.m2 > 0) : [];

  dpeList.forEach(d => lines.push(dpeLine(d, now)));
  if (!dpeList.length) lines.push('- Aucun DPE identifié dans les documents transmis.');

  const own = dpeList.filter(d => d.portee !== 'immeuble');
  if (own.length === 1) {
    const documented = own[0].classe_energie;
    const written = extractDPE(analysis);
    if (written && written.current !== documented) {
      lines.push(`- **Écart à corriger** : le texte du rapport retient la classe ${written.current}, le document indique ${documented}. Le chiffrage énergétique est à revoir sur la base du document.`);
    }
    if (/aucun (?:document|DPE)[^.\n]{0,30}(?:fourni|transmis)/i.test(analysis)) {
      lines.push('- **Écart à corriger** : le texte affirme qu’aucun DPE n’a été fourni, alors qu’un DPE figure dans les documents.');
    }
  }

  const lotList = Array.isArray(lots) ? lots : [];
  const typed = lotList.length === 1 && Number(lotList[0].m2) > 0 ? Number(lotList[0].m2) : Number(surface);
  surfaces.forEach(s => {
    const measured = `${number(s.m2)} m² (${s.type})`;
    // La comparaison n'a de sens que s'il n'y a qu'un logement
    if (lotList.length > 1 || surfaces.length > 1 || !(typed > 0)) {
      lines.push(`- Surface mesurée dans le document${s.lot ? ` (${s.lot})` : ''} : ${measured} — à rapprocher de la saisie.`);
    } else if (Math.abs(s.m2 - typed) >= 0.5) {
      lines.push(`- **Surface à confirmer** — saisie : ${number(typed)} m² ; document : ${measured}. Écart de ${number(Math.abs(s.m2 - typed))} m² : les calculs au m² reposent sur la saisie.`);
    } else {
      lines.push(`- Surface : saisie ${number(typed)} m², document ${measured} — concordantes.`);
    }
  });
  return lines;
}

function addDocumentSection(markdown, facts, context) {
  const analysis = removeSection(markdown, SECTION_TITLE);
  const lines = documentLines(facts, { now: new Date(), ...context, analysis });
  return insertSection(analysis, SECTION_TITLE, lines, 1);
}

// Pour l'affinement : le modèle réécrit le rapport sans la section, on la replace ensuite
function takeDocumentSection(markdown) {
  return { analysis: removeSection(markdown, SECTION_TITLE), previous: extractSection(markdown, SECTION_TITLE) };
}

function restoreDocumentSection(markdown, previous) {
  const analysis = removeSection(markdown, SECTION_TITLE);
  return previous ? insertSection(analysis, SECTION_TITLE, previous.split('\n'), 1) : analysis;
}

const hasFacts = facts => !!facts && ((facts.dpe || []).length > 0 || (facts.surfaces || []).length > 0);

module.exports = {
  SECTION_TITLE, EXTRACTION_PROMPT, EXTRACTION_TOOL,
  addDocumentSection, takeDocumentSection, restoreDocumentSection, hasFacts
};
