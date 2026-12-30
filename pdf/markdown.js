// ============================================================
// pdf/markdown.js — Markdown (sortie IA) → blocs structurés
// ============================================================
// Aucune syntaxe Markdown ne doit atteindre le PDF : le texte est
// découpé en blocs typés, puis chaque fragment de texte est converti
// en "runs" { text, bold, italic } débarrassés de tout marqueur.

const { cleanText } = require('./format');

// ---------- Inline ----------
// Pré-nettoyage : liens, code, HTML, barré, échappements
function precleanInline(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, ' — ')
    .replace(/<\/?[a-z][^>]*>/gi, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`+([^`]*)`+/g, '$1')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/\\([*_#|`~>\-])/g, (m, c) => '\u0000' + c.charCodeAt(0) + '\u0001'); // échappements protégés
}

function restoreEscapes(s) {
  return s.replace(/\u0000(\d+)\u0001/g, (m, code) => String.fromCharCode(Number(code)));
}

// Retire les marqueurs orphelins (nombre impair) pour qu'un ** isolé ne
// passe pas tout le reste de la ligne en gras.
function dropUnpaired(s, marker) {
  const parts = s.split(marker);
  if (parts.length % 2 === 1) return s; // pair → OK
  const last = parts.pop();
  return parts.join(marker) + last;
}

function parseInline(src) {
  let s = precleanInline(src);
  s = dropUnpaired(s, '**');
  // Après les **, les * simples restants
  const singles = s.replace(/\*\*/g, '').split('*').length - 1;
  if (singles % 2 === 1) {
    const idx = s.replace(/\*\*/g, '\u0002\u0002').lastIndexOf('*');
    if (idx >= 0) s = s.slice(0, idx) + s.slice(idx + 1);
  }
  // __gras__ et _italique_ uniquement aux frontières de mots
  s = s.replace(/(^|[^\w])__(\S(?:.*?\S)?)__(?=[^\w]|$)/g, '$1**$2**');
  s = s.replace(/(^|[^\w])_(\S(?:.*?\S)?)_(?=[^\w]|$)/g, '$1*$2*');

  const runs = [];
  let bold = false, italic = false, buf = '';
  const push = () => { if (buf) { runs.push({ text: buf, bold, italic }); buf = ''; } };
  for (let i = 0; i < s.length; i++) {
    if (s.startsWith('***', i)) { push(); bold = !bold; italic = !italic; i += 2; continue; }
    if (s.startsWith('**', i)) { push(); bold = !bold; i += 1; continue; }
    if (s[i] === '*') { push(); italic = !italic; continue; }
    buf += s[i];
  }
  push();

  // Nettoyage final de chaque run + filet de sécurité anti-Markdown
  const out = [];
  for (const r of runs) {
    let t = restoreEscapes(r.text).replace(/[*]+/g, '');
    t = cleanText(t.replace(/\s+/g, ' ')) === '' && /\S/.test(t) ? '' : t;
    if (!t) continue;
    out.push({ text: t, bold: r.bold, italic: r.italic });
  }
  // Fusion + normalisation typographique globale (les montants peuvent chevaucher deux runs)
  const merged = [];
  for (const r of out) {
    const prev = merged[merged.length - 1];
    if (prev && prev.bold === r.bold && prev.italic === r.italic) prev.text += r.text;
    else merged.push({ ...r });
  }
  merged.forEach((r, i) => {
    const lead = /^\s/.test(r.text) && i > 0 ? ' ' : '';
    const trail = /\s$/.test(r.text) && i < merged.length - 1 ? ' ' : '';
    r.text = lead + cleanText(r.text) + trail;
  });
  return merged.filter(r => r.text.trim() !== '' || r.text === ' ');
}

// Texte brut sans marqueurs (titres, cellules, extraction de données)
function plainText(src) {
  // Ne pas écraser les espaces insécables (montants "135 000 €")
  return parseInline(src).map(r => r.text).join('').replace(/[ \t\r\n]+/g, ' ').trim();
}

// ---------- Blocs ----------
const RE_HEADING = /^(#{1,6})\s*(.+?)\s*#*\s*$/;
const RE_HR = /^(\*\s*){3,}$|^(-\s*){3,}$|^(_\s*){3,}$/;
const RE_UL = /^(\s*)[-*•+]\s+(.*)$/;
const RE_OL = /^(\s*)(\d+)[.)]\s+(.*)$/;
const RE_TABLE_SEP = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const RE_BOLD_TITLE = /^\*\*([^*]{2,80})\*\*\s*:?\s*$/; // ligne "**Titre**" seule → titre de niveau 4

function splitRow(line) {
  let t = line.trim();
  // Protège les \| échappés
  t = t.replace(/\\\|/g, '\u0003');
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map(c => c.replace(/\u0003/g, '|').trim());
}

function isTableLine(line, next) {
  const t = line.trim();
  if (!t.includes('|')) return false;
  if (t.startsWith('|')) return true;
  // Tableau sans | initial : on exige la ligne de séparation juste après
  return !!(next && RE_TABLE_SEP.test(next.trim()));
}

// La police du PDF n’a ni les chiffres cerclés ni les caractères invisibles : ils sortaient en carrés
const printable = text => text
  .replace(/[\u2460-\u2473]/g, c => String(c.charCodeAt(0) - 0x245f))
  .replace(/[\u2776-\u277f]/g, c => String(c.charCodeAt(0) - 0x2775))
  .replace(/[\u2780-\u2789]/g, c => String(c.charCodeAt(0) - 0x277f))
  .replace(/[\u2790-\u2793]|[\u278a-\u278f]/g, c => String(c.charCodeAt(0) - 0x2789))
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2060\ufeff\ufffd\ue000-\uf8ff]/g, '');

function parse(markdown) {
  const lines = printable(String(markdown || '')).replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let para = [];

  const flushPara = () => {
    if (para.length) {
      const text = para.join(' ').trim();
      if (text) blocks.push({ type: 'paragraph', text });
      para = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\s+$/, '');
    const t = line.trim();

    if (!t) { flushPara(); continue; }

    // Tableaux
    if (isTableLine(line, lines[i + 1])) {
      flushPara();
      const header = splitRow(line);
      const rows = [];
      let j = i + 1;
      if (j < lines.length && RE_TABLE_SEP.test(lines[j].trim())) j++;
      while (j < lines.length && lines[j].trim().includes('|') && !RE_HEADING.test(lines[j].trim())) {
        if (!RE_TABLE_SEP.test(lines[j].trim())) rows.push(splitRow(lines[j]));
        j++;
      }
      i = j - 1;
      const n = header.length;
      const norm = rows
        .map(r => {
          const c = r.slice(0, n);
          while (c.length < n) c.push('');
          return c;
        })
        .filter(r => r.some(c => plainText(c) !== ''));
      blocks.push({ type: 'table', header, rows: norm });
      continue;
    }

    // Séparateurs
    if (RE_HR.test(t)) { flushPara(); blocks.push({ type: 'hr' }); continue; }

    // Titres # à ######
    const h = t.match(RE_HEADING);
    if (h) {
      flushPara();
      const text = plainText(h[2]);
      if (text) blocks.push({ type: 'heading', level: h[1].length, text: text.replace(/\s*:\s*$/, ''), raw: h[2] });
      continue;
    }

    // Ligne "**Titre**" seule → sous-titre
    const bt = t.match(RE_BOLD_TITLE);
    if (bt && !/\d\s*(€|%)/.test(bt[1])) {
      flushPara();
      blocks.push({ type: 'heading', level: 4, text: plainText(bt[1]).replace(/\s*:\s*$/, ''), raw: bt[1] });
      continue;
    }

    // Listes (à puces / numérotées), regroupées
    const ul = line.match(RE_UL);
    const ol = line.match(RE_OL);
    if (ul || ol) {
      flushPara();
      const ordered = !!ol && !ul;
      const items = [];
      let j = i;
      while (j < lines.length) {
        const l = lines[j].replace(/\s+$/, '');
        const mu = l.match(RE_UL);
        const mo = l.match(RE_OL);
        if (mu || mo) {
          const indent = (mu ? mu[1] : mo[1]).replace(/\t/g, '  ').length;
          items.push({
            text: mu ? mu[2] : mo[3],
            level: Math.min(2, Math.floor(indent / 2)),
            num: mo && !mu ? Number(mo[2]) : null
          });
          j++;
          continue;
        }
        // Ligne de continuation (indentée, non vide) rattachée à l'item précédent
        if (l.trim() && /^\s{2,}/.test(l) && items.length && !isTableLine(l, lines[j + 1])) {
          items[items.length - 1].text += ' ' + l.trim();
          j++;
          continue;
        }
        break;
      }
      i = j - 1;
      blocks.push({ type: 'list', ordered, items });
      continue;
    }

    // Citations
    if (t.startsWith('>')) {
      flushPara();
      const q = [];
      let j = i;
      while (j < lines.length && lines[j].trim().startsWith('>')) {
        const c = lines[j].trim().replace(/^>+\s?/, '');
        if (c) q.push(c);
        j++;
      }
      i = j - 1;
      if (q.length) blocks.push({ type: 'quote', text: q.join(' ') });
      continue;
    }

    // Une ligne "**Libellé :** valeur" commence toujours un nouveau paragraphe
    if (/^\*\*[^*]{1,60}\*\*/.test(t) && para.length) flushPara();
    para.push(t);
  }
  flushPara();
  return blocks;
}

// Regroupe les blocs en sections (par titre de niveau ≤ 2)
function toSections(blocks) {
  const sections = [];
  let current = { title: null, level: 0, blocks: [] };
  for (const b of blocks) {
    if (b.type === 'heading' && b.level <= 2) {
      if (current.title || current.blocks.length) sections.push(current);
      current = { title: b.text, level: b.level, raw: b.raw, blocks: [] };
    } else {
      current.blocks.push(b);
    }
  }
  if (current.title || current.blocks.length) sections.push(current);
  return sections;
}

module.exports = { parse, parseInline, plainText, toSections };
