// ============================================================
// pdf/format.js — Nettoyage typographique & formatage FR
// ============================================================
// Tout texte destiné au PDF passe par cleanText() :
//  - suppression des emojis (Inter n'a pas de glyphes emoji)
//  - montants normalisés "135 000 €" (espace fine insécable)
//  - m2 → m², pourcentages "12,5 %"

const NNBSP = ' '; // espace fine insécable (séparateur de milliers FR)
const NBSP = ' ';  // espace insécable (avant €, %, m²)

// ---------- Nombres & montants ----------
function fmtNumber(n, decimals = 0) {
  if (n == null || !isFinite(n)) return '';
  const neg = n < 0;
  const abs = Math.abs(n);
  const fixed = abs.toFixed(decimals);
  let [int, dec] = fixed.split('.');
  int = int.replace(/\B(?=(\d{3})+(?!\d))/g, NNBSP);
  return (neg ? '−' : '') + int + (dec && Number(dec) !== 0 ? ',' + dec : '');
}

function fmtEUR(n) {
  if (n == null || !isFinite(n)) return '—';
  return fmtNumber(Math.round(n)) + NBSP + '€';
}

// Parse le premier montant d'une chaîne ("135 000 €", "135000€", "135.000 EUR", "1,2 M€", "85 k€")
function parseAmount(str) {
  if (str == null) return null;
  if (typeof str === 'number') return isFinite(str) ? str : null;
  const s = String(str).replace(/[   ]/g, ' ');
  const m = s.match(/([−\-–]\s*)?(\d{1,3}(?:[ .]\d{3})+|\d+)(?:,(\d+))?\s*(k|K|M)?\s*(?:€|EUR\b|euros?\b)?/);
  if (!m) return null;
  let v = parseFloat(m[2].replace(/[ .]/g, '') + (m[3] ? '.' + m[3] : ''));
  if (m[4] === 'k' || m[4] === 'K') v *= 1000;
  if (m[4] === 'M') v *= 1e6;
  if (m[1]) v = -v;
  return isFinite(v) ? v : null;
}

// ---------- Emojis & caractères non rendus ----------
const EMOJI_RE = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}️︎‍⃣]/gu;
const BOX_RE = /[─-╿▀-▟]/g; // filets "━━━━" et blocs

function stripEmojis(s) {
  return s.replace(EMOJI_RE, '').replace(BOX_RE, '');
}

// ---------- Normalisation typographique ----------
function normalizeAmounts(s) {
  // Montants suivis de € / EUR / euros (avec éventuel k / M)
  s = s.replace(
    /(^|[^\d,.])(\d{1,3}(?:[   .]\d{3})+|\d{4,}|\d{1,3})(?:,(\d{1,2}))?\s*(k|K|M)?\s*(€|EUR\b|euros?\b)/g,
    (all, pre, int, dec, mult, _cur) => {
      const digits = int.replace(/[   .]/g, '');
      if (mult) {
        // "85 k€" / "1,2 M€" : on garde la notation abrégée, proprement espacée
        return pre + fmtNumber(Number(digits)) + (dec ? ',' + dec : '') + NBSP + (mult === 'M' ? 'M€' : 'k€');
      }
      let n = Number(digits);
      const decPart = dec && Number(dec) !== 0 ? ',' + dec.padEnd(2, '0') : '';
      return pre + fmtNumber(n) + decPart + NBSP + '€';
    }
  );
  // Grands nombres "nus" avec espaces ordinaires (ex: borne basse d'une fourchette "5 000 – 8 000 €")
  s = s.replace(/(^|[^\d,.])(\d{1,3}(?: \d{3})+)(?![\d,])/g, (all, pre, num) => pre + num.replace(/ /g, NNBSP));
  // €/m2, EUR/m2
  s = s.replace(/€\s*\/\s*m\s?[2²]\b/g, '€/m²');
  return s;
}

function normalizeUnits(s) {
  s = s.replace(/(\d)\s?m2\b/g, '$1' + NBSP + 'm²');
  s = s.replace(/(\d)\s?m²/g, '$1' + NBSP + 'm²');
  s = s.replace(/\bm2\b/g, 'm²');
  s = s.replace(/(\d)\s?%/g, '$1' + NBSP + '%');
  return s;
}

function cleanText(s) {
  if (s == null) return '';
  let out = String(s);
  out = stripEmojis(out);
  out = out.replace(/\t/g, ' ').replace(/[ ]{2,}/g, ' ');
  out = normalizeAmounts(out);
  out = normalizeUnits(out);
  return out.trim();
}

function fmtDateFR(d) {
  const date = d instanceof Date ? d : new Date();
  return date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
}

module.exports = { fmtNumber, fmtEUR, parseAmount, cleanText, stripEmojis, fmtDateFR, NBSP, NNBSP };
