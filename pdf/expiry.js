'use strict';

// Une validité dont la date est passée ne peut pas être présentée comme en cours,
// quoi qu'ait écrit le modèle. Idempotent.

const DATE = '(\\d{2}/\\d{2}/\\d{4})';
const END_DATE = new RegExp('(?:[ée]ch[ée]ance|valable jusqu.au|valide jusqu.au|validit[ée][^.|\\d]{0,30}jusqu.au|expire(?:ra)? le)\\s*(?:\\*\\*)?\\s*(?:fix[ée]e\\s+)?(?:au\\s+|le\\s+|:\\s*)?(?:\\*\\*)?' + DATE, 'gi');
const STILL_VALID = /(?<!(?:plus|pas)\s)(?:(?:toujours|encore)\s+(?:valable|valide|en cours de validit[ée]|dans (?:la|sa) p[ée]riode de validit[ée])|en cours de validit[ée])(?:\s+à ce jour)?(?:\s+mais à confirmer)?/gi;
const SALES = /points? forts?|commercialisation|argument|atout/i;

function toDate(value) {
  const [day, month, year] = value.split('/').map(Number);
  return new Date(year, month - 1, day, 23, 59);
}

const expiredDates = (line, now) => [...line.matchAll(END_DATE)].map(m => m[1]).filter(d => toDate(d) < now);

function flagExpired(markdown, now = new Date()) {
  const lines = String(markdown == null ? '' : markdown).split('\n');
  let sanitation = null;
  let heading = '';
  for (const line of lines) {
    if (/^#{1,3}\s/.test(line)) heading = line;
    if (/assainissement/i.test(heading + ' ' + line)) sanitation = expiredDates(line, now)[0] || sanitation;
  }
  const out = lines.map(line => {
    const date = expiredDates(line, now)[0];
    let next = line.replace(/\s*\((?:à la )?date du jour\s*:?\s*\d{2}\/\d{2}\/\d{4}\)/gi, '');
    next = date ? line.replace(STILL_VALID, `validité dépassée depuis le ${date}, à faire confirmer`) : next;
    // Un contrôle échu n'est plus un argument de vente
    if (sanitation && SALES.test(next)) {
      next = next.replace(/assainissement(?:\s+collectif)?\s+conforme(?=\s*(?:[,.;)]|$))/gi, 'assainissement collectif (contrôle échu, à refaire)');
    }
    return next;
  });
  return { analysis: out.join('\n'), sanitationExpiredOn: sanitation };
}

module.exports = { flagExpired };
