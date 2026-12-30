// ============================================================
// pdf/core.js — Briques communes à tous les dossiers PDF
// ============================================================
// Chaque type de PDF (marchand, visite, avis de valeur…) fournit une
// configuration ; core.js se charge de la page de garde, des sections,
// des encadrés DPE/DVF, de l'avis, du bloc final et de la pagination.

const { Report, C, DPE_COLORS, PAGE, M, W } = require('./engine');
const { parse, parseInline, plainText, toSections } = require('./markdown');
const { fmtEUR, fmtNumber, parseAmount, cleanText, stripEmojis, fmtDateFR } = require('./format');

// ============================================================
// EXTRACTION DE DONNÉES
// ============================================================

function collectKV(blocks) {
  const out = [];
  for (const b of blocks) {
    const texts = b.type === 'list' ? b.items.map(i => i.text) : b.type === 'paragraph' ? [b.text] : [];
    for (const t of texts) {
      const kv = Report.kvSplit(t);
      if (kv) out.push(kv);
    }
  }
  return out;
}

function findKV(kvs, re, exclude) {
  const hit = kvs.find(kv => re.test(kv.label) && !(exclude && exclude.test(kv.label)));
  return hit ? hit.value : null;
}

// Valeur d'une ligne de tableau dont la 1re cellule correspond à rowRe (colonne col, défaut : dernière)
function findTableValue(blocks, rowRe, col) {
  for (const b of blocks) {
    if (b.type !== 'table') continue;
    const row = b.rows.find(r => rowRe.test(plainText(r[0] || '')));
    if (row) {
      const idx = col == null ? row.length - 1 : col;
      const v = plainText(row[idx] || '');
      if (v) return v;
    }
  }
  return null;
}

// Total d'une sous-section dont le titre correspond à headingRe (ex : « Faire faire par un artisan ») :
// ligne « TOTAL » d'un tableau de la sous-section, ou élément « TOTAL : 75 à 145 € ».
function findSectionTotal(blocks, headingRe) {
  for (let i = 0; i < blocks.length; i++) {
    const h = blocks[i];
    if (h.type !== 'heading' || !headingRe.test(h.text)) continue;
    for (let j = i + 1; j < blocks.length; j++) {
      const b = blocks[j];
      if (b.type === 'heading' && b.level <= h.level) break;
      if (b.type === 'table') {
        const row = b.rows.find(r => /^total\b/i.test(plainText(r[0] || '')));
        if (row) {
          const vals = row.slice(1).map(c => plainText(c || '')).filter(v => /\d/.test(v));
          if (vals.length) return vals[vals.length - 1];
        }
      }
      if (b.type === 'list' || b.type === 'paragraph') {
        const texts = b.type === 'list' ? b.items.map(it => it.text) : [b.text];
        for (const t of texts) {
          const kv = Report.kvSplit(t);
          if (kv && /^total\b/i.test(kv.label) && /\d/.test(kv.value)) return kv.value;
        }
      }
    }
  }
  return null;
}

// Ligne de tableau entière (texte brut) dont une cellule correspond à re
function findTableRow(blocks, re) {
  for (const b of blocks) {
    if (b.type !== 'table') continue;
    const row = b.rows.find(r => r.some(c => re.test(plainText(c || ''))));
    if (row) return row.map(c => plainText(c || ''));
  }
  return null;
}

// Valeur d'affichage d'un chiffre clé : montant unique formaté, ou fourchette nettoyée
function kpiDisplay(value) {
  if (!value) return null;
  let v = String(value).replace(/\([^)]*\)/g, '').replace(/[ \t]+/g, ' ').trim();
  v = v.split(/\s+[—–-]\s+(?=[A-Za-zÀ-ÿ])/)[0].trim(); // retire un commentaire après tiret
  const nums = v.match(/\d[\d   .]*(?:,\d+)?/g) || [];
  if (nums.length >= 2 && /(–|-|à)/.test(v) && /€|eur/i.test(v)) {
    const a = parseAmount(nums[0]), b = parseAmount(nums[1]);
    if (a != null && b != null) return fmtNumber(a) + ' – ' + fmtEUR(b);
  }
  const n = parseAmount(v);
  if (n != null && /€|eur/i.test(v)) return fmtEUR(n);
  if (n != null && /%/.test(v)) return cleanText(v);
  if (n != null && /^\s*[−\-]?\d[\d   .,]*\s*$/.test(v)) return fmtEUR(n);
  return cleanText(v) || null;
}

// Dernier pourcentage d'une ligne du texte dont le libellé correspond (ex : "Rendement brut = … = 5,7 %")
function findPctInText(analysis, labelRe) {
  for (const line of String(analysis || '').split('\n')) {
    const p = plainText(line.replace(/^\s*[-*•]\s+/, ''));
    if (!labelRe.test(p)) continue;
    const all = p.match(/[−\-]?\d+(?:[.,]\d+)?\s*%/g);
    if (all) return cleanText(all[all.length - 1].replace('.', ','));
  }
  return null;
}

// Pourcentage "12,4 %" (premier pourcentage trouvé)
function pctDisplay(value) {
  if (!value) return null;
  const m = String(value).match(/[−\-]?\d+(?:[.,]\d+)?\s*%/);
  return m ? cleanText(m[0].replace('.', ',')) : null;
}

function rangeDisplay(a, b) {
  const x = parseAmount(a), y = parseAmount(b);
  if (x != null && y != null) return fmtNumber(x) + ' – ' + fmtEUR(y);
  return kpiDisplay(a || b);
}

// Classe DPE actuelle / visée, uniquement sur des lignes qui parlent explicitement de DPE
function extractDPE(text, kvs) {
  const L = '([A-G])';
  // Documents non vérifiés ou non rapprochés : mieux vaut aucun encadré qu'une classe choisie au hasard
  if (/DPE : rapprochement à confirmer|État documentaire : non vérifié/.test(String(text || ''))) return null;
  // Classe relevée dans un document joint : elle décrit le bien avant travaux, sans classe projetée
  const documented = [...String(text || '').matchAll(/DPE relevé dans le document joint[^\n]*?classe actuelle : ([A-G])\b/g)];
  if (documented.length === 1) return { current: documented[0][1], target: null, documented: true };
  let current = null, target = null;
  const lines = String(text || '').split('\n').filter(l => !/DPE de l’immeuble relevé/.test(l)).map(l => stripEmojis(l).replace(/[*_`#|>]/g, ' ').replace(/\s+/g, ' '));
  for (const l of lines) {
    if (!/\bDPE\b|classe [ée]nerg|[ée]tiquette [ée]nerg|classe estim/i.test(l)) continue;
    let m = l.match(new RegExp('(?:^|[\\s:(])' + L + '\\s*(?:→|->|=>|›|➜|vers)\\s*(?:la\\s+)?(?:classe\\s+)?' + L + '(?=$|[\\s).,;:])'));
    if (!m) m = l.match(new RegExp('\\bde\\s+(?:la\\s+)?(?:classe\\s+)?' + L + '\\s+à\\s+(?:la\\s+)?(?:classe\\s+)?' + L + '(?=$|[\\s).,;:])'));
    if (m) { if (!current) current = m[1]; if (!target) target = m[2]; continue; }
    m = l.match(new RegExp('(?:actuel(?:le)?|initial(?:e)?|existant|avant travaux|en l[\'’]état)[^A-Z\\d]{0,25}?(?:classe\\s+)?' + L + '(?=$|[\\s).,;:])', 'i'));
    if (m && !current) current = m[1].toUpperCase();
    m = l.match(new RegExp('(?:cible|apr[eè]s (?:les )?travaux|vis[ée]e?|objectif|projet[ée]e?|atteindre)[^A-Z\\d]{0,25}?(?:classe\\s+)?' + L + '(?=$|[\\s).,;:])', 'i'));
    if (m && !target) target = m[1].toUpperCase();
    if (!current) {
      m = l.match(new RegExp('(?:\\bDPE|classe(?: DPE)?|classe estim[ée]e(?: \\/ lue)?|DPE [ée]nergie)\\s*(?:du bien)?\\s*[:=|]\\s*(?:classe\\s+)?' + L + '(?=$|[\\s).,;:—–-])', 'i'));
      // Ligne de tableau "DPE énergie | D (214 kWh/m²/an)" (les | sont déjà remplacés par des espaces)
      if (!m) m = l.match(new RegExp('(?:DPE [ée]nergie|classe [ée]nergie|[ée]tiquette [ée]nergie)\\s+(?:classe\\s+)?' + L + '(?=$|[\\s).,;:—–-])'));
      if (m) current = m[1].toUpperCase();
    }
  }
  if (!current && kvs) {
    const v = findKV(kvs, /classe (dpe|estim|[ée]nerg)|^dpe\b/i);
    const m = v && v.match(/\b([A-G])\b/);
    if (m) current = m[1];
  }
  if (!current || !/^[A-G]$/.test(current)) return null;
  return { current, target: target && /^[A-G]$/.test(target) ? target : null };
}

// Avis / verdict : pastille colorée
const VERDICT_RULES = [
  { re: /^Avis à confirmer/i, kind: 'warning' },
  { re: /^GO avec n[ée]gociation/i, kind: 'warning' },
  { re: /^(NO GO|PASS)\b/i, kind: 'negative' },
  { re: /^GO\b/i, kind: 'positive' },
  { re: /^Passer son chemin/i, kind: 'negative' },
  { re: /^N[ée]gocier/i, kind: 'warning' },
  { re: /^Acheter/i, kind: 'positive' },
  { re: /^Rentabilit[ée] insuffisante/i, kind: 'negative' },
  { re: /^Investissement possible(?: avec travaux)?/i, kind: 'warning' },
  { re: /^Bon investissement/i, kind: 'positive' },
  { re: /^(Défavorable|Avis défavorable)/i, kind: 'negative' },
  { re: /^(Favorable|Avis favorable)/i, kind: 'positive' }
];
const DEFAULT_CAPTIONS = { positive: 'Avis favorable', warning: 'Avis favorable sous conditions', negative: 'Avis défavorable' };

function sentenceCase(s) {
  if (s.length > 4 && s === s.toUpperCase() && !/^(GO|PASS|NO GO)/.test(s)) return s.charAt(0) + s.slice(1).toLowerCase();
  return s;
}

function extractVerdict(section, captions = {}) {
  if (!section) return null;
  for (const b of section.blocks) {
    const raw = b.type === 'paragraph' ? b.text : b.type === 'list' ? b.items[0].text : b.type === 'heading' ? b.raw : null;
    if (!raw) continue;
    const emojis = raw.match(/🟢|🟡|🟠|🔴/g) || [];
    if (new Set(emojis).size > 1) return null; // gabarit recopié tel quel : ambigu
    const p = plainText(raw).replace(/^[\[(]\s*/, '');
    if (/\s\/\s/.test(p.slice(0, 50)) && /acheter|n[ée]gocier|passer|GO|PASS/i.test(p.slice(0, 50))) return null; // "Acheter / Négocier / …"
    let kind = null, label = null;
    for (const rule of VERDICT_RULES) {
      const m = p.match(rule.re);
      if (m) { kind = rule.kind; label = m[0]; break; }
    }
    if (!kind) {
      if (/🔴/.test(raw)) kind = 'negative'; else if (/🟡|🟠/.test(raw)) kind = 'warning'; else if (/🟢/.test(raw)) kind = 'positive';
      if (!kind) return null;
      const head = p.split(/\s[—–-]\s|[.:]\s/)[0];
      label = head.length <= 40 ? head : DEFAULT_CAPTIONS[kind];
    }
    label = sentenceCase(label.replace(/[\])]\s*$/, '').trim());
    const rest = p.slice(p.indexOf(label) >= 0 ? p.indexOf(label) + label.length : 0).replace(/^[\])]?\s*[:—–.\-]?\s*/, '').trim();
    return { label, kind, caption: (captions[kind] || DEFAULT_CAPTIONS[kind]), block: b, rest };
  }
  return null;
}

// Niveau de gravité (guide travaux) : [Faible] / [Modéré] / [Urgent]
function extractGravity(section) {
  if (!section) return null;
  for (const b of section.blocks) {
    if (b.type !== 'paragraph' && b.type !== 'list') continue;
    const raw = b.type === 'paragraph' ? b.text : b.items[0].text;
    const p = plainText(raw);
    if (/faible.*mod[ée]r|mod[ée]r.*urgent/i.test(p)) return null; // gabarit recopié
    const m = p.match(/^\[?\s*(urgent|mod[ée]r[ée]?|faible)\s*\]?/i);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const kind = k.startsWith('urg') ? 'negative' : k.startsWith('mod') ? 'warning' : 'positive';
    const label = 'Gravité : ' + (kind === 'negative' ? 'urgente' : kind === 'warning' ? 'modérée' : 'faible');
    const caption = kind === 'negative' ? 'Intervention rapide recommandée' : kind === 'warning' ? 'À traiter sans tarder' : 'Pas d\'urgence';
    return { label, kind, caption, block: b, rest: p.slice(m[0].length).replace(/^\s*[:—–.\-]\s*/, '').trim() };
  }
  return null;
}

// ============================================================
// RENDU : PAGE DE GARDE & EN-TÊTE COMPACT
// ============================================================

function drawCoverVisual(r, photo, location) {
  const doc = r.doc;
  const y = 112, h = 300;
  if (photo) {
    try {
      doc.save();
      doc.roundedRect(M.left, y, W, h, 6).clip();
      doc.image(photo, M.left, y, { cover: [W, h], align: 'center', valign: 'center' });
      doc.restore();
      return y + h + 30;
    } catch (e) {
      doc.restore();
      console.error('[pdf] photo de couverture illisible :', e.message);
    }
  }
  // Pas de photo : panneau ardoise avec la commune
  const loc = cleanText(location || '');
  const cm = loc.match(/\b(\d{5})\b\s*[,;]?\s*(.+)$/);
  const city = cm ? cm[2].trim() : (loc || 'RénoExpert');
  doc.roundedRect(M.left, y, W, h, 6).fill(C.slate);
  doc.save();
  doc.roundedRect(M.left, y, W, h, 6).clip();
  doc.opacity(0.06);
  for (let k = -h; k < W; k += 22) doc.moveTo(M.left + k, y + h).lineTo(M.left + k + h, y).lineWidth(1).strokeColor(C.white).stroke();
  doc.restore();
  doc.rect(M.left + 28, y + h - 96, 36, 3).fill(C.accent);
  if (cm) r.font('SB', 9, '#C9D3DF').text(cm[1], M.left + 28, y + h - 82, { characterSpacing: 1.2, lineBreak: false });
  const cs = r.fitSize(city, 'B', 30, 16, W - 56);
  r.font('B', cs, C.white).text(city, M.left + 28, y + h - 64, { width: W - 56, lineBreak: false });
  return y + h + 30;
}

function drawKpiCards(r, kpis, y, { height = 82 } = {}) {
  const doc = r.doc;
  const cards = kpis.filter(Boolean);
  if (!cards.length) return y;
  const gapX = 10;
  const n = cards.length;
  const cw = (W - gapX * (n - 1)) / n;
  cards.forEach((c, i) => {
    const x = M.left + i * (cw + gapX);
    const neg = c.tone === 'negative';
    const acc = c.tone === 'accent' || neg;
    doc.roundedRect(x, y, cw, height, 5).fill(neg ? C.negativeSoft : acc ? C.accentSoft : C.bgSoft);
    if (acc) doc.rect(x, y, cw, 3).fill(neg ? C.negative : C.accent);
    r.font('SB', 7, C.slateMid).text(c.label.toUpperCase(), x + 12, y + 14, { width: cw - 24, characterSpacing: 0.5, height: 20, ellipsis: true });
    if (c.value) {
      let val = c.value;
      let size = r.fitSize(val, 'B', 17, 9, cw - 24);
      // Fourchette trop large pour la carte : notation abrégée "385 – 412 k€"
      const rg = val.match(/^([−\-]?[\d   ]+)\s*–\s*([−\-]?[\d   ]+)\s*€$/);
      if (size < 13 && rg) {
        const a = parseAmount(rg[1]), b = parseAmount(rg[2]);
        if (a != null && b != null && Math.abs(a) >= 10000 && Math.abs(b) >= 10000) {
          val = fmtNumber(a / 1000, a % 1000 ? 1 : 0) + ' – ' + fmtNumber(b / 1000, b % 1000 ? 1 : 0) + ' k€';
          size = r.fitSize(val, 'B', 17, 9, cw - 24);
        }
      }
      r.font('B', size, neg ? C.negative : acc ? C.accentDark : C.ink).text(val, x + 12, y + 34 + (17 - size) / 2, { width: cw - 24, lineBreak: false });
      if (c.sub) r.font('R', 7.5, C.slateMid).text(r.fit(c.sub, 'R', 7.5, cw - 24), x + 12, y + 60, { lineBreak: false });
    } else {
      // Valeur absente : tiret bien visible + mention explicite
      r.font('B', 17, C.muted).text('—', x + 12, y + 33, { lineBreak: false });
      r.font('R', 7.5, C.muted).text(c.emptyText || 'Non communiqué', x + 12, y + 60, { lineBreak: false });
    }
  });
  return y + height;
}

function drawCover(r, cfg, ctx) {
  const doc = r.doc;
  const logoW = r._drawLogo(M.left, 44, 160, 42);
  if (!logoW) {
    r.font('B', 13, C.slate).text(r.fit(cleanText(r.branding.companyName || 'RénoExpert'), 'B', 13, 300), M.left, 56, { lineBreak: false });
  }
  r.font('SB', 7.5, C.accent).text(cfg.coverLabel.toUpperCase(), M.left, 52, { width: W, align: 'right', characterSpacing: 1.2, lineBreak: false });
  r.font('R', 8.5, C.slateMid).text(fmtDateFR(ctx.date), M.left, 65, { width: W, align: 'right', lineBreak: false });

  let y = drawCoverVisual(r, ctx.data.cover_photo, cfg.location);

  r.font('SB', 8, C.accent).text(cfg.eyebrow.toUpperCase(), M.left, y, { characterSpacing: 1, lineBreak: false });
  y += 16;
  const ts = r.fitSize(cfg.title, 'B', 28, 18, W);
  r.font('B', ts, C.ink).text(cfg.title, M.left, y, { width: W, lineBreak: false });
  y += ts + 12;
  const address = cleanText(cfg.location || '');
  if (address) {
    r.font('M', 13, C.slate);
    const addrH = Math.min(doc.heightOfString(address, { width: W }), 36);
    doc.text(address, M.left, y, { width: W, height: 36, ellipsis: true });
    y += addrH + 8;
  }
  const meta = (cfg.meta || []).filter(Boolean);
  if (meta.length) {
    r.font('R', 9, C.slateMid).text(r.fit(meta.join('   ·   '), 'R', 9, W), M.left, y, { lineBreak: false });
    y += 14;
  }

  let vy = drawKpiCards(r, ctx.kpis, y + 26) + 18;
  if (ctx.badge) {
    vy += r.badge((ctx.badge.coverPrefix ?? 'Avis : ') + ctx.badge.label, ctx.badge.caption, ctx.badge.kind, { size: 'small', y: vy }) + 12;
  }
  if (cfg.coverNote) {
    r.font('R', 7.5, C.muted).text(cfg.coverNote, M.left, Math.max(vy, PAGE.height - 112), { width: W, lineGap: 1.5 });
  }
}

// En-tête compact (PDF courts : sans page de garde)
function drawTitleBlock(r, cfg, ctx) {
  const doc = r.doc;
  r.font('SB', 8, C.accent).text(cfg.eyebrow.toUpperCase(), M.left, r.y, { characterSpacing: 1, lineBreak: false });
  r.font('R', 8.5, C.slateMid).text(fmtDateFR(ctx.date), M.left, r.y, { width: W, align: 'right', lineBreak: false });
  r.y += 16;
  r.font('B', 24, C.ink).text(cfg.title, M.left, r.y, { width: W });
  r.y += 4;
  const meta = (cfg.meta || []).filter(Boolean);
  if (meta.length) {
    r.font('R', 9, C.slateMid).text(meta.join('   ·   '), M.left, r.y, { width: W });
    r.y += 4;
  }
  r.y += 14;
  const kp = (ctx.kpis || []).filter(Boolean);
  if (kp.length) r.y = drawKpiCards(r, kp, r.y, { height: 78 }) + 16;
  if (ctx.badge && cfg.badgeInTitle) {
    r.y += r.badge((ctx.badge.coverPrefix || '') + ctx.badge.label, ctx.badge.caption, ctx.badge.kind, { size: 'small' }) + 14;
  }
  doc.x = M.left;
}

// ============================================================
// RENDU : ENCADRÉS MÉTIER
// ============================================================

const DPE_BOX_H = 7 * 17 + 52;

function drawDPE(r, dpe) {
  const doc = r.doc;
  const h = DPE_BOX_H;
  r.ensure(h + 10);
  const y0 = doc.y;
  doc.roundedRect(M.left, y0, W, h, 5).fill(C.bgSoft);
  r.font('SB', 8, C.slate).text('PERFORMANCE ÉNERGÉTIQUE (DPE)', M.left + 18, y0 + 14, { characterSpacing: 0.8, lineBreak: false });
  const letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const bx = M.left + 18;
  let by = y0 + 36;
  letters.forEach((l, k) => {
    const bw = 46 + k * 18;
    const active = l === dpe.current || l === dpe.target;
    doc.save();
    doc.opacity(active ? 1 : 0.35);
    doc.rect(bx, by, bw, 14).fill(DPE_COLORS[l]);
    doc.restore();
    r.font('B', 8.5, ['D', 'E'].includes(l) ? C.ink : C.white).text(l, bx + 6, by + 3, { lineBreak: false });
    const tags = [];
    if (l === dpe.current) tags.push({ t: 'Actuel', c: C.slate });
    if (l === dpe.target) tags.push({ t: 'Après travaux', c: C.accent });
    let tx = bx + bw + 8;
    tags.forEach(tag => {
      const tw = r.textWidth(tag.t, 'SB', 7) + 12;
      doc.roundedRect(tx, by + 1, tw, 12, 6).fill(tag.c);
      r.font('SB', 7, C.white).text(tag.t, tx + 6, by + 3.5, { lineBreak: false });
      tx += tw + 4;
    });
    by += 17;
  });
  const rx = M.left + 300;
  r.font('SB', 7.5, C.muted).text(dpe.target ? 'PROJECTION' : dpe.documented ? 'AVANT TRAVAUX (DOCUMENT)' : 'CLASSE ACTUELLE', rx, y0 + 44, { characterSpacing: 0.6, lineBreak: false });
  const big = dpe.target ? `${dpe.current}  →  ${dpe.target}` : dpe.current;
  r.font('B', 30, C.ink).text(big, rx, y0 + 60, { lineBreak: false });
  if (dpe.target) {
    const gain = letters.indexOf(dpe.current) - letters.indexOf(dpe.target);
    const msg = gain > 0 ? `Gain de ${gain} classe${gain > 1 ? 's' : ''} après travaux` : gain === 0 ? 'Classe maintenue' : 'Dégradation de classe';
    r.font('M', 9, gain > 0 ? C.accentDark : C.slateMid).text(msg, rx, y0 + 104, { width: W - 318 });
  }
  const cls = dpe.target || dpe.current;
  const note = cls === 'G' ? 'Classe G : location interdite pour tout nouveau bail depuis 2025 (loi Climat & Résilience).'
    : cls === 'F' ? 'Classe F : location interdite pour tout nouveau bail à partir de 2028 (loi Climat & Résilience).'
    : cls === 'E' ? 'Classe E : location interdite pour tout nouveau bail à partir de 2034 (loi Climat & Résilience).'
    : 'Classe compatible avec la mise en location (loi Climat & Résilience).';
  r.font('R', 8, C.slateMid).text(note, rx, y0 + 122, { width: W - 318, lineGap: 1 });
  doc.y = y0 + h + 14;
  doc.x = M.left;
}

function drawDVF(r, dvf, { prixM2Agent } = {}) {
  if (!dvf) return;
  const rows = [];
  const conf = { eleve: 'Élevée', moyen: 'Moyenne', faible: 'Faible' };
  for (const [label, d] of [['Maison', dvf.maison], ['Appartement', dvf.appartement]]) {
    if (!d || !d.prix_m2_median) continue;
    const brutes = d.nb_ventes_brutes && d.nb_ventes_brutes > d.nb_ventes ? ` (sur ${d.nb_ventes_brutes})` : '';
    rows.push([label, fmtEUR(d.prix_m2_median) + '/m²', `${d.nb_ventes}${brutes}`, conf[d.confiance] || d.confiance || '—']);
  }
  if (!rows.length) return;
  r.subheading('Ventes de référence (DVF) — ' + cleanText(dvf.commune || ''), 4, 80);
  r.table(['Type de bien', 'Prix médian', 'Ventes retenues', 'Fiabilité'], rows);
  r.font('I', 7.5, C.muted).text(
    'Source : Demandes de valeurs foncières (DVF), data.gouv.fr — ventes réelles ; prix atypiques écartés (au-delà de deux écarts-types de la moyenne).',
    M.left, r.y - 4, { width: W }
  );
  r.y += 10;
  const cible = parseFloat(prixM2Agent);
  const ref = (dvf.maison && dvf.maison.prix_m2_median) || (dvf.appartement && dvf.appartement.prix_m2_median);
  if (cible > 0 && ref) {
    const ecart = (cible - ref) / ref * 100;
    const pos = ecart < -10 ? 'sous la médiane du marché' : ecart > 10 ? 'au-dessus de la médiane du marché' : 'dans la médiane du marché';
    r.callout({
      title: 'Positionnement du prix',
      kind: 'neutral',
      paragraphs: [{ runs: [
        { text: 'Prix retenu : ' }, { text: fmtEUR(cible) + '/m²', bold: true },
        { text: '   ·   Médiane du secteur : ' }, { text: fmtEUR(ref) + '/m²', bold: true },
        { text: `   ·   Écart : ${ecart > 0 ? '+' : ''}${fmtNumber(ecart, 1)} % (${pos})` }
      ] }]
    });
  }
}

// ============================================================
// RENDU : BLOCS GÉNÉRIQUES
// ============================================================

const RE_STEP = /^[ÉE]tape\s*(\d+)\s*[:.\-–—]?\s*(.*)$/i;

function minHeightOf(r, b) {
  if (!b) return 0;
  switch (b.type) {
    case 'paragraph': return Math.min(r.paragraphHeight(parseInline(b.text)), 45);
    case 'list':
      if (Report.isTotalsList(b)) return 72;
      if (Report.isKvList(b)) { const h = r.kvTableHeight(r.kvRows(b)); return h <= 260 ? h : 80; }
      return r.listItemHeight(b.items[0]) + 6;
    case 'table': { const m = r.tableMeasure(b.header, b.rows); return m.total <= r.pageCapacity ? m.total : m.headPlus2; }
    case 'quote': return Math.min(r.calloutHeight({ paragraphs: [{ runs: parseInline(b.text) }] }), 120);
    case 'heading': return r.subHeight(b.text, b.level) + 40;
    default: return 20;
  }
}

// Hauteur minimale à garder avec un titre : si le bloc suivant est lui-même un sous-titre,
// on additionne aussi ce qui le suit (titre → sous-titre → tableau restent ensemble).
function minAt(r, blocks, i, depth = 0) {
  const b = blocks[i];
  if (!b) return 0;
  if (b.type === 'heading' && depth < 3) {
    const own = b.level >= 3 && RE_STEP.test(b.text) ? 32 : r.subHeight(b.text, b.level) + 8;
    return Math.min(own + minAt(r, blocks, i + 1, depth + 1), r.pageCapacity * 0.85);
  }
  let h = minHeightOf(r, b);
  // Bloc qui porte l'encadré DPE : il voyage avec lui
  if (r._anchor && r._anchor.block === b) h += r._anchor.height;
  return Math.min(h, r.pageCapacity * 0.85);
}

// Hauteur complète d'un bloc (pour le garder groupé avec l'encadré DPE)
function fullHeightOf(r, b) {
  if (b.type === 'paragraph') return r.paragraphHeight(parseInline(b.text));
  if (b.type === 'list') {
    if (Report.isKvList(b)) return r.kvTableHeight(r.kvRows(b));
    return b.items.reduce((a, it) => a + r.listItemHeight(it), 0) + 8;
  }
  return minHeightOf(r, b);
}

function renderBlocks(r, blocks, opts = {}) {
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const anchor = r._anchor && r._anchor.block === b ? r._anchor : null;
    if (anchor) {
      const need = fullHeightOf(r, b) + anchor.height + 8;
      if (need <= r.pageCapacity) r.ensure(need);
    }
    switch (b.type) {
      case 'heading': {
        const step = b.level >= 3 && b.text.match(RE_STEP);
        if (step) r.stepHeading(step[1], step[2] || ('Étape ' + step[1]), minAt(r, blocks, i + 1));
        else r.subheading(b.text, Math.max(3, b.level), minAt(r, blocks, i + 1));
        break;
      }
      case 'paragraph': {
        const runs = parseInline(b.text);
        if (opts.paragraphsAsCallout) r.callout({ paragraphs: [{ runs }], kind: opts.paragraphsAsCallout });
        else r.paragraph(runs);
        break;
      }
      case 'list':
        if (Report.isTotalsList(b)) r.totalsStrip(r.kvRows(b));
        else if (Report.isKvList(b)) r.kvTable(r.kvRows(b).map(kv => ({ label: kv.label, value: kv.value })));
        else r.list(b);
        break;
      case 'table':
        r.table(b.header, b.rows, { highlight: opts.highlight });
        break;
      case 'quote':
        r.callout({ paragraphs: [{ runs: parseInline(b.text) }], kind: 'info' });
        break;
      default:
        break;
    }
    if (anchor && !anchor.drawn) {
      anchor.drawn = true;
      r.gap(2);
      anchor.draw();
    }
  }
}

function blocksToCalloutParagraphs(blocks) {
  const out = [];
  for (const b of blocks) {
    if (b.type === 'paragraph') out.push({ runs: parseInline(b.text) });
    else if (b.type === 'list') b.items.forEach(it => out.push({ runs: parseInline(it.text), bullet: true }));
    else if (b.type === 'quote') out.push({ runs: parseInline(b.text) });
    else if (b.type === 'heading') out.push({ runs: [{ text: b.text, bold: true }] });
  }
  return out.filter(p => p.runs.length);
}

// Encadré simple à partir de lignes de texte
function textCallout(r, { title, lines, kind = 'neutral', bullets = false }) {
  const paragraphs = (lines || []).filter(Boolean).map(l => ({ runs: parseInline(l), bullet: bullets }));
  if (paragraphs.length) r.callout({ title, paragraphs, kind });
}

function closingHeight(r, cfg, compact) {
  let h = 0;
  for (const c of cfg.closing || []) {
    h += r.calloutHeight({ title: c.title, paragraphs: (c.lines || []).filter(Boolean).map(l => ({ runs: parseInline(l) })) }) + 12;
  }
  if (cfg.disclaimer) h += (compact ? 14 : 24) + r.measure(cfg.disclaimer, { size: compact ? 6.8 : 7.5, lineGap: compact ? 1 : 1.5 }) + 4;
  return h;
}

function drawClosing(r, cfg, compact) {
  r.gap(compact ? 4 : 10);
  r.beginClosing(Math.min(closingHeight(r, cfg, compact), r.pageCapacity));
  for (const c of cfg.closing || []) textCallout(r, c);
  if (cfg.disclaimer) {
    r.doc.moveTo(M.left, r.y).lineTo(M.left + W, r.y).lineWidth(0.5).strokeColor(C.line).stroke();
    r.y += compact ? 6 : 10;
    r.font('SB', compact ? 7 : 7.5, C.slateMid).text('AVERTISSEMENT', M.left, r.y, { characterSpacing: 0.8 });
    r.y += compact ? 2 : 3;
    r.font('R', compact ? 6.8 : 7.5, C.muted).text(cfg.disclaimer, M.left, r.y, { width: W, lineGap: compact ? 1 : 1.5 });
  }
}

// Titre de section : retire les consignes du prompt "(OBLIGATOIRE)" et passe les titres tout en capitales en casse normale
function cleanTitle(t) {
  let s = String(t || '').replace(/\s*\((?:section\s+)?(?:obligatoire|facultatif|optionnel)\)\s*/gi, ' ').trim();
  const letters = s.replace(/[^A-Za-zÀ-ÿ]/g, '');
  if (letters.length > 4 && letters === letters.toUpperCase()) s = s.charAt(0) + s.slice(1).toLowerCase();
  return s;
}

// ============================================================
// ASSEMBLAGE D'UN DOSSIER
// ============================================================
// cfg : voir reports.js / marchandReport.js
function buildReport(cfg, data, opts) {
  const analysis = String(cfg.analysis != null ? cfg.analysis : (data.analysis || ''));
  const blocks = parse(analysis);
  let sections = toSections(cfg.filterBlocks ? cfg.filterBlocks(blocks) : blocks);
  if (cfg.dropTitle) {
    sections = sections.filter(s => !(s.level === 1 && cfg.dropTitle.test(s.title || '') && !s.blocks.length));
    sections.forEach(s => { if (s.level === 1 && cfg.dropTitle.test(s.title || '')) s.title = null; });
  }
  const kvs = collectKV(blocks);
  const ctx = { data, analysis, blocks, sections, kvs, date: new Date() };
  ctx.dpe = cfg.dpe ? extractDPE(analysis, kvs) : null; // avant les chiffres clés (carte "Classe DPE")
  ctx.kpis = cfg.kpis ? cfg.kpis(ctx) : [];
  ctx.badge = cfg.badge ? cfg.badge(ctx) : null;

  const r = new Report({ title: cfg.docTitle, branding: cfg.branding, headerRight: cfg.headerRight });

  if (cfg.cover) {
    drawCover(r, cfg, ctx);
    r.newPage();
  } else {
    drawTitleBlock(r, cfg, ctx);
  }

  for (const c of cfg.intro || []) textCallout(r, c);

  // Repère des sections spéciales
  const findIdx = re => (re ? sections.findIndex(s => re.test(s.title || '')) : -1);
  let dpeAfter = -1;
  if (ctx.dpe) {
    for (const re of [].concat(cfg.dpe.after || [])) { dpeAfter = findIdx(re); if (dpeAfter >= 0) break; }
    if (dpeAfter < 0) dpeAfter = 0;
  }
  let dpeDrawn = !ctx.dpe;
  // Option "near" : l'encadré DPE suit immédiatement la ligne qui mentionne le DPE, et voyage avec elle
  if (ctx.dpe && cfg.dpe.near) {
    const reDpe = /\bDPE\b|classe [ée]nerg|[ée]tiquette [ée]nerg/i;
    let target = null;
    for (const s of sections) {
      target = s.blocks.find(b => (b.type === 'paragraph' && reDpe.test(b.text)) || (b.type === 'list' && b.items.some(it => reDpe.test(it.text))));
      if (target) break;
    }
    if (target) {
      dpeAfter = -1;
      r._anchor = { block: target, height: DPE_BOX_H + 16, draw: () => { drawDPE(r, ctx.dpe); dpeDrawn = true; } };
    }
  }
  const titled = sections.map((s, i) => (s.title ? i : -1)).filter(i => i >= 0);
  const lastTitled = titled[titled.length - 1];
  let num = 0;

  sections.forEach((s, idx) => {
    const t = (s.title || '').toLowerCase();
    const first = s.blocks[0];
    const handler = (cfg.handlers || []).find(h => h.re.test(t));
    const isSynth = cfg.synthRe && cfg.synthRe.test(t);
    const isBadge = ctx.badge && ctx.badge.section === s;
    const cut = s.blocks.findIndex(x => x.type === 'heading' || x.type === 'table');
    const synthHead = cut < 0 ? s.blocks : s.blocks.slice(0, cut);
    const synthTail = cut < 0 ? [] : s.blocks.slice(cut);

    if (opts.breakBeforeLast && idx === lastTitled && !r.atTop()) r.newPage();

    // Titre de partie (# Diagnostic / # Procédure) sans contenu propre
    if (s.title && s.level === 1 && !s.blocks.length) {
      r.gap(14);
      r.ensure(110);
      r.font('SB', 8.5, C.accent).text(s.title.toUpperCase(), M.left, r.y, { characterSpacing: 1.4 });
      r.y += 2;
      r.doc.rect(M.left, r.y, 28, 2).fill(C.accent);
      r.y += 6;
      return;
    }

    if (s.title) {
      let minNext = minAt(r, s.blocks, 0);
      if (handler && handler.minNext) minNext = handler.minNext;
      if (isSynth) minNext = Math.min(r.calloutHeight({ paragraphs: blocksToCalloutParagraphs(synthHead) }) || 40, 200);
      if (isBadge) minNext = 60;
      r.section(cleanTitle(s.title), ++num, minNext);
    }

    if (handler && handler.render(r, s, ctx) !== false) {
      // rendu spécifique effectué
    } else if (isBadge) {
      r.ensure(60);
      const hh = r.badge(ctx.badge.label, ctx.badge.caption, ctx.badge.kind, { size: 'large' });
      r.y += hh + 14;
      if (ctx.badge.rest) r.paragraph(parseInline(ctx.badge.rest.charAt(0).toUpperCase() + ctx.badge.rest.slice(1)));
      renderBlocks(r, s.blocks.filter(x => x !== ctx.badge.block));
    } else if (isSynth) {
      const paras = blocksToCalloutParagraphs(synthHead);
      if (paras.length) r.callout({ paragraphs: paras, kind: 'info' });
      renderBlocks(r, synthTail);
    } else if (cfg.offersRe && cfg.offersRe.test(t)) {
      renderBlocks(r, s.blocks, { highlight: row => row.some(c => /recommand/i.test(c)), paragraphsAsCallout: 'warning' });
    } else if (cfg.dvf && cfg.dvf.sectionRe && cfg.dvf.sectionRe.test(t)) {
      drawDVF(r, cfg.dvf.data, cfg.dvf);
      cfg.dvf.drawn = true;
      renderBlocks(r, s.blocks);
    } else {
      renderBlocks(r, s.blocks, { highlight: row => row.some(c => /recommand/i.test(c)) });
    }

    if (!dpeDrawn && idx === dpeAfter) {
      r.gap(4);
      drawDPE(r, ctx.dpe);
      dpeDrawn = true;
    }
  });
  if (!dpeDrawn) drawDPE(r, ctx.dpe);
  if (cfg.dvf && cfg.dvf.data && !cfg.dvf.drawn && cfg.dvf.fallback) { drawDVF(r, cfg.dvf.data, cfg.dvf); cfg.dvf.drawn = true; }

  drawClosing(r, cfg, opts.compact);
  return r;
}

// Génère le PDF ; si le bloc final se retrouve seul sur une dernière page,
// on recommence en version compacte, puis en regroupant la dernière section avec lui.
function produce(makeCfg, data, res) {
  const attempts = [{}, { compact: true }, { compact: true, breakBeforeLast: true }];
  let r = null;
  for (let i = 0; i < attempts.length; i++) {
    const cfg = makeCfg();
    r = buildReport(cfg, data, attempts[i]);
    if (!r.closingOrphan || i === attempts.length - 1) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${cfg.fileName}"`);
      r.doc.pipe(res);
      r.finalize({ coverPage: !!cfg.cover });
      return;
    }
    r.doc.end(); // brouillon jeté
  }
}

// Branding normalisé pour le moteur
function makeBranding(b, fallbackName) {
  b = b || {};
  return {
    companyName: (b.agence_nom && cleanText(b.agence_nom)) || (fallbackName && cleanText(fallbackName)) || null,
    adresse: b.agence_adresse || null,
    telephone: b.agence_telephone || null,
    email: b.agence_email || null,
    site: b.agence_site || null,
    logoBuffer: b.logo_buffer || null,
    whiteLabel: !!(b.agence_nom || b.logo_buffer)
  };
}

function cityOf(location) {
  const loc = cleanText(location || '');
  const m = loc.match(/\b\d{5}\b\s*[,;]?\s*(.+)$/);
  return m ? m[1].trim() : loc;
}

function slugify(s, fallback) {
  return (cleanText(s || '') || fallback).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || fallback;
}

module.exports = {
  Report, C, M, W, PAGE,
  parse, parseInline, plainText, toSections,
  fmtEUR, fmtNumber, parseAmount, cleanText,
  collectKV, findKV, findTableValue, findTableRow, findSectionTotal, kpiDisplay, pctDisplay, rangeDisplay, findPctInText,
  extractDPE, extractVerdict, extractGravity,
  renderBlocks, blocksToCalloutParagraphs, minHeightOf, textCallout,
  buildReport, produce, makeBranding, cityOf, slugify
};
