// ============================================================
// pdf/engine.js — Moteur de mise en page des dossiers PDF
// ============================================================
// Charte : bleu ardoise / anthracite, accent sarcelle #1F7A6D, Inter.
// Règles de pagination :
//  - marges réelles (le texte long se coupe au-dessus du pied de page)
//  - un titre n'est jamais laissé seul en bas de page (keep-with-next)
//  - un tableau qui tient sur une page n'est jamais coupé ; sinon il est
//    découpé avec en-tête répété et au moins 2 lignes par morceau.

const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const { parseInline, plainText } = require('./markdown');
const { cleanText } = require('./format');

const FONT_DIR = path.join(__dirname, '..', 'fonts');
const FONTS = {
  R: 'Inter-Regular.ttf',
  M: 'Inter-Medium.ttf',
  SB: 'Inter-SemiBold.ttf',
  B: 'Inter-Bold.ttf',
  I: 'Inter-Italic.ttf'
};

const C = {
  ink: '#1F2329',        // anthracite — texte principal
  slate: '#2F3E52',      // bleu ardoise — titres, en-têtes
  slateMid: '#56657A',   // texte secondaire
  muted: '#8592A3',      // libellés, mentions
  line: '#E3E8EE',       // filets fins
  lineStrong: '#C9D1DB',
  bgSoft: '#F4F6F8',     // fonds de cartes
  bgHeader: '#EDF1F5',   // en-têtes de tableaux
  accent: '#1F7A6D',     // sarcelle
  accentSoft: '#E9F4F2',
  accentDark: '#175E54',
  negative: '#B4443A',
  negativeSoft: '#F9ECEA',
  warning: '#A86B12',
  warningSoft: '#FBF4E6',
  white: '#FFFFFF'
};

const DPE_COLORS = { A: '#009C6D', B: '#52B153', C: '#78BD76', D: '#F4E70F', E: '#F0B40F', F: '#EB8235', G: '#D7221F' };

const PAGE = { width: 595.28, height: 841.89 };
const M = { top: 80, bottom: 64, left: 50, right: 50 };
const W = PAGE.width - M.left - M.right;
const EPS = 2; // marge de sécurité anti-saut de page automatique

const RENO_LOGO = (() => {
  for (const n of ['renoexpert-horizontal-800x213.png', 'renoexpert-horizontal-1600x426.png', 'renoexpert-horizontal-400x106.png']) {
    const p = path.join(__dirname, '..', n);
    if (fs.existsSync(p)) return p;
  }
  return null;
})();

function fontFor(run, base) {
  if (run.bold && run.italic) return 'B';
  if (run.bold) return base === 'R' ? 'SB' : 'B';
  if (run.italic) return 'I';
  return base || 'R';
}

class Report {
  constructor({ title, branding, headerRight }) {
    this.doc = new PDFDocument({
      size: 'A4',
      bufferPages: true,
      margins: { ...M },
      info: { Title: title, Author: (branding && branding.companyName) || 'RénoExpert', Creator: 'RénoExpert', Producer: 'RénoExpert' }
    });
    for (const [k, f] of Object.entries(FONTS)) this.doc.registerFont(k, path.join(FONT_DIR, f));
    this.doc.font('R');
    this.branding = branding || {};
    this.headerRight = headerRight || '';
    this.logo = null;
    try {
      if (this.branding.logoBuffer) this.logo = this.doc.openImage(this.branding.logoBuffer);
      else if (!this.branding.whiteLabel && RENO_LOGO) this.logo = this.doc.openImage(RENO_LOGO);
    } catch (e) {
      console.error('[pdf] logo illisible, repli texte :', e.message);
      this.logo = null;
    }
    this.logoIsDefault = !!this.logo && !this.branding.logoBuffer;
    this.closingOrphan = false;
    this.doc.on('pageAdded', () => { this.doc.x = M.left; this.doc.y = M.top; });
  }

  // Bloc final (contact, avertissement) : signale s'il se retrouve seul sur une nouvelle page
  beginClosing(h) {
    if (this.doc.y + h > this.bottom - EPS && !this.atTop()) {
      this.newPage();
      this.closingOrphan = true;
    }
  }

  // Étape numérotée (guides de travaux) : pastille + titre
  stepHeading(n, title, minNext = 40) {
    const th = this.measure(title, { font: 'SB', size: 11.5, width: W - 34 });
    this.gap(10);
    this.ensure(th + 10 + minNext);
    const doc = this.doc;
    const y0 = doc.y;
    doc.circle(M.left + 11, y0 + 8, 11).fill(C.accent);
    this.font('B', String(n).length > 1 ? 9 : 10, C.white).text(String(n), M.left, y0 + 3.2, { width: 22, align: 'center', lineBreak: false });
    this.font('SB', 11.5, C.ink).text(title, M.left + 32, y0 + 1, { width: W - 34, lineGap: 1 });
    doc.y = Math.max(doc.y, y0 + 22) + 6;
    doc.x = M.left;
  }

  // Pastille d'avis (GO / PASS / gravité…) : grande dans le corps, petite en couverture
  badge(label, caption, kind, { size = 'large', x = M.left, y = this.doc.y } = {}) {
    const doc = this.doc;
    const [fg, bg] = kind === 'negative' ? [C.negative, C.negativeSoft] : kind === 'warning' ? [C.warning, C.warningSoft] : [C.accent, C.accentSoft];
    const big = size === 'large';
    const fs = big ? 13 : 9, hh = big ? 32 : 22, dotR = big ? 4.5 : 3, padL = big ? 28 : 19;
    const lw = this.textWidth(label, big ? 'B' : 'SB', fs) + padL + (big ? 12 : 7);
    doc.roundedRect(x, y, lw, hh, hh / 2).fill(bg);
    doc.circle(x + (big ? 16 : 11), y + hh / 2, dotR).fill(fg);
    this.font(big ? 'B' : 'SB', fs, fg).text(label, x + padL, y + (hh - fs * 1.2) / 2 + (big ? 0.5 : 0.3), { lineBreak: false });
    if (caption) {
      this.font('R', big ? 9 : 8.5, C.slateMid).text(this.fit(caption, 'R', big ? 9 : 8.5, W - lw - 14), x + lw + (big ? 14 : 12), y + hh / 2 - 5.5, { lineBreak: false });
    }
    return hh;
  }

  // ---------- Géométrie ----------
  get y() { return this.doc.y; }
  set y(v) { this.doc.y = v; }
  get bottom() { return PAGE.height - M.bottom; }
  get space() { return this.bottom - this.doc.y; }
  get pageCapacity() { return this.bottom - M.top; }
  atTop() { return this.doc.y <= M.top + 1; }
  newPage() { this.doc.addPage(); }
  ensure(h) {
    if (this.doc.y + h > this.bottom - EPS && !this.atTop()) { this.newPage(); return true; }
    return false;
  }
  gap(h) { if (!this.atTop()) this.doc.y += h; }

  // ---------- Texte ----------
  font(f, size, color) { this.doc.font(f).fontSize(size); if (color) this.doc.fillColor(color); return this.doc; }

  measure(text, { font = 'R', size = 9.5, width = W, lineGap = 2.5, characterSpacing = 0 } = {}) {
    if (!text) return 0;
    this.doc.font(font).fontSize(size);
    return this.doc.heightOfString(text, { width, lineGap, characterSpacing });
  }

  textWidth(text, font, size, characterSpacing = 0) {
    this.doc.font(font).fontSize(size);
    return this.doc.widthOfString(text, { characterSpacing });
  }

  measureRuns(runs, opts = {}) {
    const text = runs.map(r => r.text).join('');
    const allBold = runs.length && runs.every(r => r.bold);
    const base = opts.font || 'R';
    return this.measure(text, { ...opts, font: allBold ? fontFor({ bold: true }, base) : base });
  }

  // Texte enrichi (gras/italique) — s'écoule sur plusieurs pages si nécessaire
  richText(runs, { x = M.left, y = this.doc.y, width = W, size = 9.5, color = C.ink, lineGap = 2.5, font = 'R', align = 'left', boldColor } = {}) {
    if (!runs || !runs.length) return;
    const doc = this.doc;
    runs.forEach((r, i) => {
      doc.font(fontFor(r, font)).fontSize(size).fillColor(r.bold && boldColor ? boldColor : color);
      const opts = { width, lineGap, align, continued: i < runs.length - 1 };
      if (i === 0) doc.text(r.text, x, y, opts);
      else doc.text(r.text, opts);
    });
    doc.x = M.left;
  }

  // Tronque un texte sur une ligne avec "…"
  fit(text, font, size, width) {
    this.doc.font(font).fontSize(size);
    if (this.doc.widthOfString(text) <= width) return text;
    let t = text;
    while (t.length > 1 && this.doc.widthOfString(t + '…') > width) t = t.slice(0, -1);
    return t.trimEnd() + '…';
  }

  // Plus grande taille de police (≤ max) pour tenir sur une ligne
  fitSize(text, font, max, min, width) {
    let s = max;
    while (s > min && this.textWidth(text, font, s) > width) s -= 0.5;
    return s;
  }

  // ---------- Titres ----------
  sectionHeight(title) { return 22 + this.measure(title, { font: 'B', size: 15, width: W - 30 }) + 14; }

  section(title, num, minNext = 60) {
    const h = this.sectionHeight(title);
    this.gap(16);
    this.ensure(h + minNext);
    // L'en-tête (numéro + titre + filet) ne doit jamais être coupé par un saut de page
    if (this.doc.y + h > this.bottom - EPS) this.newPage();
    const doc = this.doc;
    const y0 = doc.y;
    if (num != null) {
      this.font('SB', 10, C.accent).text(String(num).padStart(2, '0'), M.left, y0 + 4, { lineBreak: false, characterSpacing: 0.5 });
    }
    const tx = num != null ? M.left + 30 : M.left;
    this.font('B', 15, C.ink).text(title, tx, y0, { width: W - (tx - M.left), lineGap: 1 });
    const ly = doc.y + 6;
    doc.moveTo(M.left, ly).lineTo(M.left + W, ly).lineWidth(0.75).strokeColor(C.line).stroke();
    doc.y = ly + 12;
    doc.x = M.left;
  }

  subHeight(text, level) {
    if (level <= 3) return 8 + this.measure(text, { font: 'SB', size: 11.5 }) + 6;
    return 6 + this.measure(text.toUpperCase(), { font: 'SB', size: 8.5, characterSpacing: 0.6 }) + 5;
  }

  subheading(text, level, minNext = 40) {
    const h = this.subHeight(text, level);
    this.ensure(h + minNext);
    if (level <= 3) {
      this.gap(8);
      this.font('SB', 11.5, C.slate).text(text, M.left, this.doc.y, { width: W, lineGap: 1 });
      this.doc.y += 6;
    } else {
      this.gap(6);
      this.font('SB', 8.5, C.slateMid).text(text.toUpperCase(), M.left, this.doc.y, { width: W, characterSpacing: 0.6 });
      this.doc.y += 5;
    }
    this.doc.x = M.left;
  }

  // ---------- Paragraphes ----------
  paragraphHeight(runs, width = W) { return this.measureRuns(runs, { width }) + 7; }

  paragraph(runs, { size = 9.5, color = C.ink, x = M.left, width = W } = {}) {
    if (!runs.length) return;
    const lineH = size * 1.45;
    const h = this.measureRuns(runs, { size, width });
    this.ensure(Math.min(h, lineH * 3));
    this.richText(runs, { x, width, size, color, boldColor: C.ink });
    this.doc.y += 7;
  }

  // ---------- Listes ----------
  listItemHeight(item, width = W) {
    const indent = item.level * 14;
    return this.measureRuns(parseInline(item.text), { width: width - indent - 16 }) + 5;
  }

  list(block) {
    const doc = this.doc;
    let counter = 0;
    block.items.forEach(item => {
      const indent = item.level * 14;
      const raw = item.text;
      const dot = /🟢/.test(raw) ? C.accent : /🟡|🟠/.test(raw) ? C.warning : /🔴/.test(raw) ? C.negative : null;
      const runs = parseInline(raw);
      if (!runs.length) return;
      const tx = M.left + indent + 16;
      const h = this.measureRuns(runs, { width: W - indent - 16 });
      this.ensure(Math.min(h, 40));
      const y0 = doc.y;
      if (block.ordered) {
        counter = item.num || counter + 1;
        this.font('SB', 9.5, C.accent).text(counter + '.', M.left + indent, y0, { width: 14, lineBreak: false });
      } else if (dot) {
        doc.circle(M.left + indent + 4, y0 + 6.5, 3.6).fill(dot);
      } else if (item.level === 0) {
        doc.circle(M.left + indent + 4, y0 + 6.5, 2).fill(C.accent);
      } else {
        doc.circle(M.left + indent + 4, y0 + 6.5, 1.8).lineWidth(0.8).strokeColor(C.slateMid).stroke();
      }
      this.richText(runs, { x: tx, y: y0, width: W - indent - 16, boldColor: C.ink });
      doc.y += 4;
    });
    doc.y += 4;
  }

  // ---------- Liste "Libellé : valeur" → tableau clé/valeur ----------
  static kvSplit(text) {
    const p = plainText(text);
    const m = p.match(/^(.{2,70}?)\s*:\s+(.+)$/);
    if (!m) return null;
    return { label: m[1].trim(), value: m[2].trim() };
  }

  static isKvList(block) {
    if (block.type !== 'list' || block.items.length < 2) return false;
    const kvs = block.items.map(i => Report.kvSplit(i.text));
    return kvs.every(kv => kv && kv.value.length <= 60);
  }

  kvRows(block) {
    return block.items.map(i => Report.kvSplit(i.text)).filter(Boolean);
  }

  kvTableHeight(rows, width = W) {
    let h = 0;
    for (const r of rows) {
      const lh = Math.max(this.measure(r.label, { size: 9.5, width: width * 0.58 }), this.measure(r.value, { font: 'SB', size: 9.5, width: width * 0.42 - 12 }));
      h += lh + 12;
    }
    return h + 8;
  }

  kvTable(rows, { x = M.left, width = W, keepTogether = true } = {}) {
    const doc = this.doc;
    const h = this.kvTableHeight(rows, width);
    if (keepTogether && h <= this.pageCapacity) this.ensure(h);
    rows.forEach((r, i) => {
      const isTotal = /^(sous-)?total\b|^budget total|^co[uû]t total/i.test(r.label);
      const lw = width * 0.58;
      const vw = width * 0.42 - 12;
      const rh = Math.max(this.measure(r.label, { size: 9.5, width: lw }), this.measure(r.value, { font: 'SB', size: 9.5, width: vw })) + 12;
      this.ensure(rh);
      const y0 = doc.y;
      if (isTotal) {
        doc.rect(x, y0, width, rh).fill(C.accentSoft);
        doc.moveTo(x, y0).lineTo(x + width, y0).lineWidth(1).strokeColor(C.accent).stroke();
      }
      this.font(isTotal ? 'SB' : 'R', 9.5, isTotal ? C.ink : C.slateMid).text(r.label, x + 8, y0 + 6, { width: lw - 8 });
      this.font(isTotal ? 'B' : 'SB', 9.5, C.ink).text(r.value, x + lw, y0 + 6, { width: vw, align: 'right' });
      if (!isTotal && i < rows.length - 1) {
        doc.moveTo(x, y0 + rh).lineTo(x + width, y0 + rh).lineWidth(0.5).strokeColor(C.line).stroke();
      }
      doc.y = y0 + rh;
    });
    doc.x = M.left;
    doc.y += 10;
  }

  // ---------- Bandeau de totaux (2 à 4 montants) ----------
  static isTotalsList(block) {
    if (!Report.isKvList(block) || block.items.length > 4) return false;
    return block.items.every(i => { const kv = Report.kvSplit(i.text); return /total|budget/i.test(kv.label) && /\d/.test(kv.value) && kv.value.length <= 30; });
  }

  totalsStrip(rows) {
    const doc = this.doc;
    const n = rows.length, gapX = 10, h = 58;
    const cw = (W - gapX * (n - 1)) / n;
    this.ensure(h + 12);
    const y0 = doc.y;
    rows.forEach((r, i) => {
      const x = M.left + i * (cw + gapX);
      const last = i === n - 1;
      doc.roundedRect(x, y0, cw, h, 4).fill(last ? C.accentSoft : C.bgSoft);
      const label = r.label.replace(/\s*total\s*$/i, '').replace(/^total\s+/i, '') || r.label;
      this.font('SB', 7, C.slateMid).text(this.fit(label.toUpperCase(), 'SB', 7, cw - 24), x + 12, y0 + 12, { characterSpacing: 0.5, lineBreak: false });
      const s = this.fitSize(r.value, 'B', 15, 9, cw - 24);
      this.font('B', s, last ? C.accentDark : C.ink).text(r.value, x + 12, y0 + 28, { lineBreak: false });
    });
    doc.y = y0 + h + 14;
    doc.x = M.left;
  }

  // ---------- Encadrés ----------
  calloutHeight({ title, paragraphs, width = W }) {
    let h = 24;
    if (title) h += 16;
    for (const p of paragraphs) h += this.measureRuns(p.runs, { width: width - 36 - (p.bullet ? 12 : 0) }) + 5;
    return h - 5;
  }

  // paragraphs : [{ runs, bullet }]
  callout({ title, paragraphs, kind = 'info', width = W }) {
    const doc = this.doc;
    const pal = {
      info: [C.accentSoft, C.accent, C.accentDark],
      warning: [C.warningSoft, C.warning, C.warning],
      negative: [C.negativeSoft, C.negative, C.negative],
      neutral: [C.bgSoft, C.slate, C.slate]
    }[kind] || [C.bgSoft, C.slate, C.slate];
    const h = this.calloutHeight({ title, paragraphs, width });
    if (h <= this.pageCapacity) this.ensure(h);
    const y0 = doc.y;
    // Encadré plus haut qu'une page (rare) : on dessine sans fond pour laisser le texte s'écouler
    const drawBox = h <= this.space + EPS;
    if (drawBox) {
      doc.roundedRect(M.left, y0, width, h, 4).fill(pal[0]);
      doc.rect(M.left, y0, 3, h).fill(pal[1]);
    }
    let y = y0 + 12;
    if (title) {
      this.font('SB', 8, pal[2]).text(title.toUpperCase(), M.left + 18, y, { width: width - 36, characterSpacing: 0.8 });
      y += 16;
    }
    doc.y = y;
    for (const p of paragraphs) {
      const x = M.left + 18 + (p.bullet ? 12 : 0);
      if (p.bullet) doc.circle(M.left + 22, doc.y + 6.5, 1.9).fill(pal[1]);
      this.richText(p.runs, { x, y: doc.y, width: width - 36 - (p.bullet ? 12 : 0), boldColor: C.ink });
      doc.y += 5;
    }
    doc.y = drawBox ? y0 + h + 12 : doc.y + 12;
    doc.x = M.left;
  }

  // ---------- Tableaux ----------
  static isNumericCell(t) {
    const s = t.replace(/[  ]/g, ' ').trim();
    if (!s || s === '—' || s === '-') return null; // neutre
    return /^[−\-+~≈]?\s*\d[\d\s.,]*\s*(k€|M€|€|%|m²|€\/m²|mois|ans?|an)?(\s*(–|-|à)\s*[−\-+]?\d[\d\s.,]*\s*(k€|M€|€|%|m²|€\/m²)?)?(\s*(HT|TTC))?$/i.test(s);
  }

  _tableModel(header, rows) {
    const head = header.map(h => plainText(h));
    const body = rows.map(r => r.map(c => parseInline(c)));
    const bodyText = body.map(r => r.map(runs => runs.map(x => x.text).join('').trim()));
    const n = head.length;
    const numeric = head.map((_, i) => {
      let num = 0, tot = 0;
      for (const r of bodyText) {
        const v = Report.isNumericCell(r[i] || '');
        if (v === null) continue;
        tot++; if (v) num++;
      }
      return tot > 0 && num / tot >= 0.6 && i > 0;
    });
    const isTotal = bodyText.map((r, ri) => {
      const first = (r[0] || '').toLowerCase();
      if (/^(sous-)?total\b|^budget total|^co[uû]t total|^total/.test(first)) return true;
      // Ligne de synthèse entièrement en gras (ex : "**Cash-flow net mensuel** | **-298 €**"), en dernière position
      const cells = body[ri].filter(c => c.length);
      return ri === bodyText.length - 1 && bodyText.length > 1 && cells.length > 0 && cells.every(c => c.every(x => x.bold));
    });
    return { head, body, bodyText, n, numeric, isTotal };
  }

  _layoutColumns(model, size) {
    const pad = 7;
    const nat = [], min = [];
    for (let i = 0; i < model.n; i++) {
      const texts = [model.head[i], ...model.bodyText.map(r => r[i] || '')];
      let wNat = 0, wMin = 0;
      texts.forEach((t, k) => {
        const f = k === 0 || model.isTotal[k - 1] ? 'SB' : (i === 0 ? 'M' : 'R');
        const s = k === 0 ? size - 0.5 : size;
        wNat = Math.max(wNat, this.textWidth(t, f, s));
        for (const word of t.split(/[ —]+/)) wMin = Math.max(wMin, this.textWidth(word, 'SB', s));
      });
      nat.push(Math.min(wNat, 260) + pad * 2);
      min.push(Math.max(wMin + pad * 2, 36));
    }
    const sumNat = nat.reduce((a, b) => a + b, 0);
    const sumMin = min.reduce((a, b) => a + b, 0);
    if (sumMin > W) return null;
    // Six colonnes ou plus avec du texte long : illisible en tableau → fiches
    const longText = i => i > 0 && !model.numeric[i] && model.bodyText.some(r => (r[i] || '').length > 30);
    if (model.n >= 6 && model.head.some((_, i) => longText(i))) return null;
    let widths;
    if (sumNat <= W) {
      const extra = W - sumNat;
      const textCols = nat.map((_, i) => !model.numeric[i]);
      const base = nat.reduce((a, w, i) => a + (textCols[i] ? w : 0), 0) || sumNat;
      widths = nat.map((w, i) => w + (textCols[i] || base === sumNat ? extra * (w / base) : 0));
    } else {
      const k = (W - sumMin) / (sumNat - sumMin);
      widths = min.map((m, i) => m + (nat[i] - m) * k);
    }
    return { widths, pad, size };
  }

  _rowHeight(cells, layout, bold, rich) {
    let h = 0;
    cells.forEach((t, i) => {
      const emphasized = rich && rich[i] && rich[i].some(run => run.bold);
      const font = bold || emphasized ? 'SB' : (i === 0 ? 'M' : 'R');
      h = Math.max(h, this.measure(t, { font, size: layout.size, width: layout.widths[i] - layout.pad * 2, lineGap: 1.5 }));
    });
    return h + 12;
  }

  tableMeasure(header, rows) {
    const model = this._tableModel(header, rows);
    let layout = null;
    for (const s of [9, 8.5, 8, 7.5]) { layout = this._layoutColumns(model, s); if (layout) break; }
    if (!layout) return { model, layout: null, total: this._cardsHeight(model), headPlus2: 120 };
    const headH = this._rowHeight(model.head, { ...layout, size: layout.size - 0.5 }, true);
    const rowHs = model.bodyText.map((r, i) => this._rowHeight(r, layout, model.isTotal[i], model.body[i]));
    const total = headH + rowHs.reduce((a, b) => a + b, 0) + 12;
    const headPlus2 = headH + rowHs.slice(0, 2).reduce((a, b) => a + b, 0);
    return { model, layout, headH, rowHs, total, headPlus2 };
  }

  table(header, rows, { highlight } = {}) {
    if (!rows.length) return;
    const m = this.tableMeasure(header, rows);
    if (!m.layout) return this._cards(m.model);
    const { model, layout, headH, rowHs } = m;
    const doc = this.doc;

    if (m.total <= this.space) { /* tient ici */ }
    else if (m.total <= this.pageCapacity) this.newPage();
    else if (this.space < m.headPlus2 + EPS) this.newPage();

    const drawHead = () => {
      const y0 = doc.y;
      doc.rect(M.left, y0, W, headH).fill(C.bgHeader);
      let x = M.left;
      model.head.forEach((t, i) => {
        this.font('SB', layout.size - 0.5, C.slate).text(t, x + layout.pad, y0 + 6, {
          width: layout.widths[i] - layout.pad * 2, align: model.numeric[i] ? 'right' : 'left', lineGap: 1.5
        });
        x += layout.widths[i];
      });
      doc.y = y0 + headH;
    };

    drawHead();
    model.body.forEach((cells, ri) => {
      const rh = rowHs[ri];
      const remaining = rowHs.length - ri;
      // Saut de page : jamais une seule ligne orpheline en haut de la page suivante
      const needed = remaining === 2 ? rh + rowHs[ri + 1] : rh;
      if (doc.y + needed > this.bottom - EPS && ri > 0) {
        this.newPage();
        drawHead();
      }
      const y0 = doc.y;
      const total = model.isTotal[ri];
      const hl = !total && highlight && highlight(model.bodyText[ri]);
      if (total || hl) {
        doc.rect(M.left, y0, W, rh).fill(C.accentSoft);
        doc.moveTo(M.left, y0).lineTo(M.left + W, y0).lineWidth(total ? 1 : 0.6).strokeColor(C.accent).stroke();
      }
      let x = M.left;
      let drawn = y0 + rh;
      cells.forEach((runs, i) => {
        const w = layout.widths[i] - layout.pad * 2;
        const align = model.numeric[i] ? 'right' : 'left';
        const color = i === 0 ? C.ink : C.ink;
        if (align === 'right' || total) {
          this.font(total ? 'SB' : (i === 0 ? 'M' : 'R'), layout.size, color)
            .text(model.bodyText[ri][i], x + layout.pad, y0 + 6, { width: w, align, lineGap: 1.5 });
        } else {
          this.richText(runs.length ? runs : [{ text: '' }], { x: x + layout.pad, y: y0 + 6, width: w, size: layout.size, font: i === 0 ? 'M' : 'R', lineGap: 1.5 });
        }
        // La ligne suivante ne commence jamais avant la fin réelle du texte
        drawn = Math.max(drawn, doc.y + 4);
        x += layout.widths[i];
      });
      if (!total) doc.moveTo(M.left, drawn).lineTo(M.left + W, drawn).lineWidth(0.5).strokeColor(C.line).stroke();
      doc.y = drawn;
    });
    doc.x = M.left;
    doc.y += 12;
  }

  // Repli : trop de colonnes → une fiche par ligne. La 1re cellule sert de titre,
  // les valeurs courtes sont rangées par trois, les textes longs prennent toute la largeur.
  _cardFields(model, row) {
    const third = (W - 48) / 3;
    const short = [], long = [];
    for (let i = 1; i < model.n; i++) {
      const field = { label: model.head[i].toUpperCase(), value: row[i] || '—' };
      (this.textWidth(field.value, 'M', 9) <= third - 4 ? short : long).push(field);
    }
    const lines = [];
    for (let i = 0; i < short.length; i += 3) lines.push({ cells: short.slice(i, i + 3), width: third });
    for (const field of long) lines.push({ cells: [field], width: W - 24 });
    for (const line of lines) {
      line.labelH = Math.max(...line.cells.map(c => this.measure(c.label, { font: 'SB', size: 7, width: line.width - 4, characterSpacing: 0.4 })));
      line.height = line.labelH + 3 + Math.max(...line.cells.map(c => this.measure(c.value, { font: 'M', size: 9, width: line.width - 4 }))) + 8;
    }
    return lines;
  }

  _cardHeight(model, row) {
    const title = this.measure(row[0] || '—', { font: 'SB', size: 10.5, width: W - 24 });
    return 10 + title + 8 + this._cardFields(model, row).reduce((a, l) => a + l.height, 0) + 4;
  }

  _cardsHeight(model) {
    return model.bodyText.reduce((a, r) => a + this._cardHeight(model, r) + 8, 6);
  }

  _cards(model) {
    const doc = this.doc;
    model.bodyText.forEach(r => {
      const h = this._cardHeight(model, r);
      this.ensure(h + 8);
      const y0 = doc.y;
      doc.roundedRect(M.left, y0, W, h, 4).lineWidth(0.75).strokeColor(C.lineStrong).stroke();
      const title = r[0] || '—';
      this.font('SB', 10.5, C.slate).text(title, M.left + 12, y0 + 10, { width: W - 24 });
      let y = y0 + 10 + this.measure(title, { font: 'SB', size: 10.5, width: W - 24 }) + 8;
      for (const line of this._cardFields(model, r)) {
        line.cells.forEach((c, k) => {
          const x = M.left + 12 + k * (line.width + 12);
          this.font('SB', 7, C.muted).text(c.label, x, y, { width: line.width - 4, characterSpacing: 0.4 });
          this.font('M', 9, C.ink).text(c.value, x, y + line.labelH + 3, { width: line.width - 4 });
        });
        y += line.height;
      }
      doc.y = y0 + h + 8;
      doc.x = M.left;
    });
    doc.y += 6;
  }

  // ---------- En-têtes / pieds de page (appliqués à la fin) ----------
  _drawLogo(x, y, maxW, maxH) {
    if (!this.logo) return 0;
    const r = Math.min(maxW / this.logo.width, maxH / this.logo.height);
    const w = this.logo.width * r, h = this.logo.height * r;
    const iy = y + (maxH - h) / 2;
    this.doc.image(this.logo, x, iy, { width: w, height: h });
    if (this.logoIsDefault) this._retagDefaultLogo(x, iy, w, h);
    return w;
  }

  // Le PNG RénoExpert contient le slogan "DIAGNOSTIC · IMMOBILIER · IA" : on le masque
  // (aplat de la couleur exacte du fond) et on réécrit le slogan en vectoriel.
  // Coordonnées relevées sur l'image 800×213 : slogan x 236→643, hauteur de capitale y 140→154.
  _retagDefaultLogo(x, y, w, h) {
    const doc = this.doc;
    const sx = w / 800, sy = h / 213;
    doc.rect(x + 226 * sx, y + 134 * sy, 428 * sx, 26 * sy).fill('#0F1F3D');
    const text = 'ANALYSE & CHIFFRAGE IMMOBILIER';
    doc.font('SB');
    const f = doc._font;
    const capRatio = (f.capHeight || 727) / 1000;
    let size = (14.5 * sy) / capRatio;
    doc.fontSize(size);
    const targetW = 407 * sx;
    const natural = doc.widthOfString(text);
    let cs = (targetW - natural) / (text.length - 1);
    if (cs < 0) { size = size * targetW / natural; cs = 0; }
    const top = y + 140 * sy - ((f.ascender - (f.capHeight || 727)) / 1000) * size;
    doc.fontSize(size).fillColor('#E6D092').text(text, x + 236 * sx, top, { characterSpacing: cs, lineBreak: false });
  }

  _contactLine() {
    const b = this.branding;
    const parts = [b.companyName, b.adresse, b.telephone, b.email, b.site].filter(Boolean).map(cleanText);
    return parts.length ? parts.join('  ·  ') : 'RénoExpert  ·  renoexpert.fr';
  }

  drawHeader() {
    const doc = this.doc;
    const y = 30;
    const w = this._drawLogo(M.left, y - 2, 120, 22);
    if (!w) {
      this.font('SB', 9.5, C.slate).text(this.fit(cleanText(this.branding.companyName || 'RénoExpert'), 'SB', 9.5, 220), M.left, y + 4, { lineBreak: false });
    }
    if (this.headerRight) {
      const t = this.fit(this.headerRight, 'R', 8, W - 160);
      this.font('R', 8, C.muted).text(t, M.left, y + 6, { width: W, align: 'right', lineBreak: false });
    }
    doc.moveTo(M.left, 58).lineTo(M.left + W, 58).lineWidth(0.5).strokeColor(C.line).stroke();
  }

  drawFooter(pageNum, total, showNumber) {
    const doc = this.doc;
    const y = PAGE.height - 46;
    doc.moveTo(M.left, y).lineTo(M.left + W, y).lineWidth(0.5).strokeColor(C.line).stroke();
    const line = this._contactLine();
    const cs = this.fitSize(line, 'R', 7.5, 6.5, W - 50);
    const contact = this.fit(line, 'R', cs, W - 50);
    this.font('R', cs, C.slateMid).text(contact, M.left, y + 9 + (7.5 - cs) / 2, { lineBreak: false });
    if (showNumber) {
      this.font('SB', 8, C.slate).text(`${pageNum} / ${total}`, M.left, y + 8.5, { width: W, align: 'right', lineBreak: false });
    }
    if (this.branding.companyName && this.branding.whiteLabel) {
      this.font('R', 6.5, C.muted).text('Réalisé avec RénoExpert', M.left, y + 22, { lineBreak: false });
    }
  }

  finalize({ coverPage = true } = {}) {
    const doc = this.doc;
    const range = doc.bufferedPageRange();
    for (let i = 0; i < range.count; i++) {
      doc.switchToPage(range.start + i);
      const saved = { ...doc.page.margins };
      doc.page.margins.bottom = 0;
      doc.page.margins.top = 0;
      const isCover = coverPage && i === 0;
      if (!isCover) this.drawHeader();
      this.drawFooter(i + 1, range.count, !isCover);
      doc.page.margins.bottom = saved.bottom;
      doc.page.margins.top = saved.top;
    }
    doc.end();
  }
}

module.exports = { Report, C, DPE_COLORS, PAGE, M, W };
