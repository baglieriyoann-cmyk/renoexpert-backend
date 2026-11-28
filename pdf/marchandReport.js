// ============================================================
// pdf/marchandReport.js — Dossier d'opération Marchand de Biens
// ============================================================
// Entrée : texte Markdown de l'analyse (prompt PROMPTS.marchand) +
// données du formulaire. Aucune logique métier n'est recalculée :
// on structure et on met en forme ce que l'analyse contient.

const { Report, C, DPE_COLORS, PAGE, M, W } = require('./engine');
const { parse, parseInline, plainText, toSections } = require('./markdown');
const { fmtEUR, fmtNumber, parseAmount, cleanText, stripEmojis, fmtDateFR } = require('./format');

// ============================================================
// EXTRACTION DE DONNÉES
// ============================================================

// Toutes les paires "Libellé : valeur" trouvées dans les listes et paragraphes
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

// Valeur d'affichage d'un chiffre clé : montant unique formaté, ou fourchette nettoyée
function kpiDisplay(value) {
  if (!value) return null;
  let v = value.replace(/\([^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  v = v.split(/\s+[—–-]\s+(?=[A-Za-zÀ-ÿ])/)[0].trim(); // retire un commentaire après tiret
  const nums = v.match(/\d[\d   .]*(?:,\d+)?/g) || [];
  if (nums.length >= 2 && /(–|-|à)/.test(v)) {
    const a = parseAmount(nums[0]), b = parseAmount(nums[1]);
    if (a != null && b != null) return fmtNumber(a) + ' – ' + fmtEUR(b);
  }
  const n = parseAmount(v);
  if (n != null && /€|eur/i.test(v)) return fmtEUR(n);
  if (n != null && /%/.test(v)) return v;
  return n != null ? fmtEUR(n) : cleanText(v);
}

function extractKPIs(blocks, sections, data) {
  const kvs = collectKV(blocks);
  const prixKV = findKV(kvs, /^prix (d['’]\s?)?achat\b/i, /propos|max|plafond/i);
  const prix = prixKV || (data.prix_demande ? String(data.prix_demande) + ' €' : null);

  let travaux = findKV(kvs, /budget (total )?travaux|total travaux|co[uû]t (total )?des travaux/i);
  if (!travaux) {
    const mat = parseAmount(findKV(kvs, /travaux mat[ée]riaux|^mat[ée]riaux total/i));
    const mo = parseAmount(findKV(kvs, /travaux main|^main d['’]\s?[œo]e?uvre total/i));
    if (mat != null && mo != null) travaux = fmtEUR(mat + mo);
  }
  if (!travaux) {
    // Ligne "Total" du tableau des postes travaux
    for (const b of blocks) {
      if (b.type !== 'table' || !/poste/i.test(plainText(b.header[0] || ''))) continue;
      const tot = b.rows.find(r => /total/i.test(plainText(r[0])));
      if (tot) { travaux = plainText(tot[tot.length - 1]); break; }
    }
  }

  const revente = findKV(kvs, /prix de revente|revente estim|valeur apr[eè]s travaux|chiffre d['’]affaires/i, /ajustement/i);
  const marge = findKV(kvs, /^marge brute|^marge nette|^marge\b/i);
  const renta = findKV(kvs, /rentabilit[ée]|taux de marge/i);

  return {
    prix: kpiDisplay(prix),
    travaux: kpiDisplay(travaux),
    revente: kpiDisplay(revente),
    marge: kpiDisplay(marge),
    margeValue: parseAmount(marge),
    renta: renta ? cleanText(renta.replace(/\([^)]*\)/g, '').trim()) : null
  };
}

// Classe DPE actuelle / visée, uniquement sur des lignes qui parlent explicitement de DPE
function extractDPE(text) {
  const L = '([A-G])';
  let current = null, target = null;
  const lines = String(text || '').split('\n').map(l => stripEmojis(l).replace(/[*_`#|>]/g, ' ').replace(/\s+/g, ' '));
  for (const l of lines) {
    if (!/\bDPE\b|classe [ée]nerg|[ée]tiquette [ée]nerg/i.test(l)) continue;
    let m = l.match(new RegExp('(?:^|[\\s:(])' + L + '\\s*(?:→|->|=>|›|➜|vers)\\s*(?:la\\s+)?(?:classe\\s+)?' + L + '(?=$|[\\s).,;:])'));
    if (!m) m = l.match(new RegExp('\\bde\\s+(?:la\\s+)?(?:classe\\s+)?' + L + '\\s+à\\s+(?:la\\s+)?(?:classe\\s+)?' + L + '(?=$|[\\s).,;:])'));
    if (m) { if (!current) current = m[1]; if (!target) target = m[2]; continue; }
    m = l.match(new RegExp('(?:actuel(?:le)?|initial(?:e)?|existant|avant travaux|en l[\'’]état)[^A-Z\\d]{0,25}?(?:classe\\s+)?' + L + '(?=$|[\\s).,;:])', 'i'));
    if (m && !current) current = m[1].toUpperCase();
    m = l.match(new RegExp('(?:cible|apr[eè]s (?:les )?travaux|vis[ée]e?|objectif|projet[ée]e?|atteindre)[^A-Z\\d]{0,25}?(?:classe\\s+)?' + L + '(?=$|[\\s).,;:])', 'i'));
    if (m && !target) target = m[1].toUpperCase();
    if (!current) {
      m = l.match(new RegExp('\\bDPE\\s*(?:du bien)?\\s*[:=]\\s*(?:classe\\s+)?' + L + '(?=$|[\\s).,;:])'));
      if (m) current = m[1];
    }
  }
  if (!current || !/[A-G]/.test(current)) return null;
  return { current, target: target && /[A-G]/.test(target) ? target : null };
}

function extractVerdict(section) {
  if (!section) return null;
  for (const b of section.blocks) {
    const raw = b.type === 'paragraph' ? b.text : b.type === 'list' ? b.items[0].text : b.type === 'heading' ? b.raw : null;
    if (!raw) continue;
    const emojis = (raw.match(/🟢|🟡|🟠|🔴/g) || []);
    if (new Set(emojis).size > 1) return null; // gabarit recopié tel quel : ambigu
    const p = plainText(raw);
    let v = null;
    if (/🔴/.test(raw) || /^(PASS|NO GO)\b/i.test(p)) v = { label: 'PASS', kind: 'negative', caption: 'Opération déconseillée en l\'état' };
    else if (/🟡|🟠/.test(raw) || /^GO avec n[ée]gociation/i.test(p)) v = { label: 'GO avec négociation', kind: 'warning', caption: 'Opération viable sous réserve de négociation du prix' };
    else if (/🟢/.test(raw) || /^GO\b/i.test(p)) v = { label: 'GO', kind: 'positive', caption: 'Opération recommandée' };
    if (!v) return null;
    const rest = p.replace(/^(GO avec n[ée]gociation|NO GO|PASS|GO)\s*[:—–.\-]?\s*/i, '').trim();
    return { ...v, block: b, rest };
  }
  return null;
}

// ============================================================
// RENDU
// ============================================================

function verdictColors(kind) {
  return kind === 'negative' ? [C.negative, C.negativeSoft] : kind === 'warning' ? [C.warning, C.warningSoft] : [C.accent, C.accentSoft];
}

function drawCover(r, ctx) {
  const doc = r.doc;
  const { kpis, data, verdict } = ctx;

  // En-tête de couverture : logo / nom de la société, date
  const logoW = r._drawLogo(M.left, 44, 160, 42);
  if (!logoW) {
    r.font('B', 13, C.slate).text(r.fit(cleanText(r.branding.companyName || 'RénoExpert'), 'B', 13, 300), M.left, 56, { lineBreak: false });
  }
  r.font('SB', 7.5, C.accent).text('DOSSIER D\'OPÉRATION', M.left, 52, { width: W, align: 'right', characterSpacing: 1.2, lineBreak: false });
  r.font('R', 8.5, C.slateMid).text(fmtDateFR(ctx.date), M.left, 65, { width: W, align: 'right', lineBreak: false });

  // Photo principale
  let y = 112;
  if (data.cover_photo) {
    const h = 300;
    try {
      doc.save();
      doc.roundedRect(M.left, y, W, h, 6).clip();
      doc.image(data.cover_photo, M.left, y, { cover: [W, h], align: 'center', valign: 'center' });
      doc.restore();
      y += h + 30;
    } catch (e) {
      doc.restore();
      console.error('[pdf marchand] photo de couverture illisible :', e.message);
      y = 150;
    }
  }
  if (!data.cover_photo || y === 150) {
    // Pas de photo : panneau ardoise avec la commune, même emprise que la photo
    const h = 300;
    const loc = cleanText(data.location || '');
    const cm = loc.match(/\b(\d{5})\b\s*[,;]?\s*(.+)$/);
    const city = cm ? cm[2].trim() : (loc || 'Opération immobilière');
    y = 112;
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
    y += h + 30;
  }

  // Titre & adresse
  r.font('SB', 8, C.accent).text('MARCHAND DE BIENS  ·  ARTICLE 1115 DU CGI', M.left, y, { characterSpacing: 1, lineBreak: false });
  y += 16;
  r.font('B', 28, C.ink).text('Étude d\'opération', M.left, y, { width: W, lineBreak: false });
  y += 40;
  const address = cleanText(data.location || '') || 'Adresse non précisée';
  r.font('M', 13, C.slate);
  const addrH = Math.min(doc.heightOfString(address, { width: W }), 36);
  doc.text(address, M.left, y, { width: W, height: 36, ellipsis: true });
  y += addrH + 8;
  const meta = [];
  if (data.mb_societe) meta.push('Porteur du projet : ' + cleanText(data.mb_societe));
  if (data.surface && Number(data.surface) > 0) meta.push('Surface totale : ' + fmtNumber(Number(data.surface)) + ' m²');
  if (data.nb_lots && Number(data.nb_lots) > 1) meta.push(data.nb_lots + ' lots');
  if (meta.length) {
    r.font('R', 9, C.slateMid).text(r.fit(meta.join('   ·   '), 'R', 9, W), M.left, y, { lineBreak: false });
    y += 14;
  }

  // Bandeau des 4 chiffres clés
  const kpiY = y + 26;
  const gapX = 10;
  const cw = (W - gapX * 3) / 4;
  const ch = 82;
  const negMarge = kpis.margeValue != null && kpis.margeValue < 0;
  const cards = [
    { label: 'Prix d\'achat', value: kpis.prix },
    { label: 'Budget travaux estimé', value: kpis.travaux },
    { label: 'Valeur après travaux', value: kpis.revente },
    { label: 'Marge estimée', value: kpis.marge, sub: kpis.renta ? 'Rentabilité ' + kpis.renta : null, accent: true }
  ];
  cards.forEach((c, i) => {
    const x = M.left + i * (cw + gapX);
    doc.roundedRect(x, kpiY, cw, ch, 5).fill(c.accent ? (negMarge ? C.negativeSoft : C.accentSoft) : C.bgSoft);
    if (c.accent) doc.rect(x, kpiY, cw, 3).fill(negMarge ? C.negative : C.accent);
    r.font('SB', 7, C.slateMid).text(c.label.toUpperCase(), x + 12, kpiY + 14, { width: cw - 24, characterSpacing: 0.5, lineBreak: false });
    const val = c.value || '—';
    const size = r.fitSize(val, 'B', 17, 9, cw - 24);
    r.font('B', size, c.accent ? (negMarge ? C.negative : C.accentDark) : C.ink).text(val, x + 12, kpiY + 34 + (17 - size) / 2, { width: cw - 24, lineBreak: false });
    if (c.sub) r.font('R', 7.5, C.slateMid).text(r.fit(c.sub, 'R', 7.5, cw - 24), x + 12, kpiY + 60, { lineBreak: false });
  });

  // Avis de l'analyste
  let vy = kpiY + ch + 18;
  if (verdict) {
    const [fg, bg] = verdictColors(verdict.kind);
    const label = 'Avis : ' + verdict.label;
    const lw = r.textWidth(label, 'SB', 9) + 26;
    doc.roundedRect(M.left, vy, lw, 22, 11).fill(bg);
    doc.circle(M.left + 11, vy + 11, 3).fill(fg);
    r.font('SB', 9, fg).text(label, M.left + 19, vy + 6.5, { lineBreak: false });
    r.font('R', 8.5, C.slateMid).text(r.fit(verdict.caption, 'R', 8.5, W - lw - 12), M.left + lw + 12, vy + 7, { lineBreak: false });
    vy += 34;
  }

  // Note fiscale en pied de couverture
  r.font('R', 7.5, C.muted).text(
    'Régime des marchands de biens (art. 1115 du CGI) : engagement de revente sous 5 ans, droits d\'enregistrement réduits (frais d\'acquisition d\'environ 3 %). Montants exprimés en euros.',
    M.left, Math.max(vy, PAGE.height - 112), { width: W, lineGap: 1.5 }
  );
}

function drawDPE(r, dpe) {
  const doc = r.doc;
  const h = 7 * 17 + 52;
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
    doc.opacity(active || (!dpe.target && !dpe.current) ? 1 : 0.35);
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
  // Synthèse à droite
  const rx = M.left + 300;
  r.font('SB', 7.5, C.muted).text(dpe.target ? 'PROJECTION' : 'CLASSE ACTUELLE', rx, y0 + 44, { characterSpacing: 0.6, lineBreak: false });
  const big = dpe.target ? `${dpe.current}  →  ${dpe.target}` : dpe.current;
  r.font('B', 30, C.ink).text(big, rx, y0 + 60, { lineBreak: false });
  if (dpe.target) {
    const gain = letters.indexOf(dpe.current) - letters.indexOf(dpe.target);
    const msg = gain > 0 ? `Gain de ${gain} classe${gain > 1 ? 's' : ''} après travaux` : gain === 0 ? 'Classe maintenue' : 'Dégradation de classe';
    r.font('M', 9, gain > 0 ? C.accentDark : C.slateMid).text(msg, rx, y0 + 104, { width: W - 318 });
  }
  const louable = ['F', 'G'].includes(dpe.target || dpe.current);
  r.font('R', 8, C.slateMid).text(
    louable ? 'Classe F/G : logement progressivement interdit à la location (loi Climat & Résilience).' : 'Classe compatible avec la mise en location (loi Climat & Résilience).',
    rx, y0 + 122, { width: W - 318, lineGap: 1 }
  );
  doc.y = y0 + h + 14;
  doc.x = M.left;
}

function drawDVF(r, dvf) {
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
  r.font('I', 7.5, C.muted).text('Source : Demandes de valeurs foncières (DVF), data.gouv.fr — ventes réelles, valeurs extrêmes exclues (±2σ).', M.left, r.y - 4, { width: W });
  r.y += 8;
}

// Bilan financier : Coûts | Revenus + Marge
function drawFinancial(r, section) {
  const groups = { couts: [], revenus: [], marge: [] };
  const notes = [];
  const others = [];
  let current = null;
  for (const b of section.blocks) {
    if (b.type === 'heading') {
      const t = b.text.toLowerCase();
      current = /co[uû]t|d[ée]pense|emploi/.test(t) ? 'couts' : /revenu|recette|ressource|vente/.test(t) ? 'revenus' : /marge|r[ée]sultat|rentab/.test(t) ? 'marge' : null;
      if (!current) others.push(b);
      continue;
    }
    if (b.type === 'list' && current) {
      for (const it of b.items) {
        const kv = Report.kvSplit(it.text);
        if (kv && !/ajustement|justification/i.test(kv.label)) groups[current].push(kv);
        else notes.push(plainText(it.text));
      }
      continue;
    }
    if (b.type === 'paragraph' && current) { notes.push(plainText(b.text)); continue; }
    others.push(b);
  }
  if (!groups.couts.length && !groups.marge.length) return false; // format inattendu → rendu générique

  const shortLabel = l => l.replace(/\s*\(([^)]{16,})\)/g, '').trim();
  const doc = r.doc;
  const leftW = W * 0.58;
  const rightW = W - leftW;
  const couts = groups.couts.map(kv => ({ label: shortLabel(kv.label), value: kpiDisplay(kv.value) || kv.value }));
  const leftH = 34 + r.kvTableHeight(couts, leftW - 24);

  const rev = groups.revenus.map(kv => ({ label: shortLabel(kv.label), value: kpiDisplay(kv.value) || kv.value }));
  const mar = groups.marge.map(kv => ({ label: shortLabel(kv.label), value: /%/.test(kv.value) ? cleanText(kv.value.replace(/\([^)]*\)/g, '').trim()) : (kpiDisplay(kv.value) || kv.value), raw: kv.value }));
  const rightH = 30 + rev.length * 44 + mar.length * 48 + 10;
  const h = Math.max(leftH, rightH);

  r.ensure(h + 12);
  const y0 = doc.y;
  doc.roundedRect(M.left, y0, W, h, 5).lineWidth(0.75).strokeColor(C.lineStrong).stroke();
  doc.save();
  doc.roundedRect(M.left + leftW, y0, rightW, h, 5).clip();
  doc.rect(M.left + leftW, y0, rightW, h).fill(C.bgSoft);
  doc.restore();
  doc.moveTo(M.left + leftW, y0).lineTo(M.left + leftW, y0 + h).lineWidth(0.75).strokeColor(C.lineStrong).stroke();

  // Colonne gauche : coûts
  r.font('SB', 7.5, C.slateMid).text('COÛTS DE L\'OPÉRATION', M.left + 18, y0 + 16, { characterSpacing: 0.8, lineBreak: false });
  doc.y = y0 + 34;
  r.kvTable(couts, { x: M.left + 12, width: leftW - 24, keepTogether: false });

  // Colonne droite : revenus & marge
  const rx = M.left + leftW + 18;
  const rw = rightW - 36;
  let y = y0 + 16;
  if (rev.length) {
    r.font('SB', 7.5, C.slateMid).text('REVENUS', rx, y, { characterSpacing: 0.8, lineBreak: false });
    y += 14;
    rev.forEach(kv => {
      r.font('R', 8, C.slateMid).text(r.fit(kv.label, 'R', 8, rw), rx, y, { lineBreak: false });
      const s = r.fitSize(kv.value, 'B', 15, 9, rw);
      r.font('B', s, C.ink).text(kv.value, rx, y + 12, { lineBreak: false });
      y += 44;
    });
  }
  if (mar.length) {
    r.font('SB', 7.5, C.slateMid).text('MARGE', rx, y, { characterSpacing: 0.8, lineBreak: false });
    y += 14;
    mar.forEach((kv, i) => {
      const neg = parseAmount(kv.raw) != null && parseAmount(kv.raw) < 0;
      r.font('R', 8, C.slateMid).text(r.fit(kv.label, 'R', 8, rw), rx, y, { lineBreak: false });
      const max = i === 0 ? 20 : 14;
      const s = r.fitSize(kv.value, 'B', max, 9, rw);
      r.font('B', s, neg ? C.negative : C.accentDark).text(kv.value, rx, y + 12, { lineBreak: false });
      y += i === 0 ? 50 : 42;
    });
  }
  doc.y = y0 + h + 10;
  doc.x = M.left;

  if (notes.length) {
    r.callout({ paragraphs: notes.filter(Boolean).map(n => ({ runs: parseInline(n) })), kind: 'neutral' });
  }
  if (others.length) renderBlocks(r, others);
  return true;
}

// ---------- Rendu générique d'une suite de blocs ----------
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

function renderBlocks(r, blocks, opts = {}) {
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    switch (b.type) {
      case 'heading':
        r.subheading(b.text, Math.max(3, b.level), minHeightOf(r, blocks[i + 1]));
        break;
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
      case 'hr':
      default:
        break;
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

// ============================================================
// GÉNÉRATEUR
// ============================================================
function generateMarchandPDF(data, res) {
  const analysis = String(data.analysis || '');
  const blocks = parse(analysis);
  let sections = toSections(blocks);

  // Le titre H1 "Dossier Marchand de Biens" est remplacé par la page de garde
  sections = sections.filter(s => !(s.level === 1 && /dossier|marchand de biens/i.test(s.title || '') && !s.blocks.length));
  sections.forEach(s => { if (s.level === 1 && /dossier|marchand de biens/i.test(s.title || '')) s.title = null; });

  const date = new Date();
  const kpis = extractKPIs(blocks, sections, data);
  const dpe = extractDPE(analysis);
  const recoSection = sections.find(s => /recommandation|conclusion|avis final/i.test(s.title || ''));
  const verdict = extractVerdict(recoSection);

  const b = data.branding || {};
  const companyName = (b.agence_nom && cleanText(b.agence_nom)) || (data.mb_societe && cleanText(data.mb_societe)) || null;
  const branding = {
    companyName,
    adresse: b.agence_adresse || null,
    telephone: b.agence_telephone || null,
    email: b.agence_email || null,
    site: b.agence_site || null,
    logoBuffer: b.logo_buffer || null,
    whiteLabel: !!(b.agence_nom || b.logo_buffer)
  };

  const locClean = cleanText(data.location || '');
  const cityM = locClean.match(/\b\d{5}\b\s*[,;]?\s*(.+)$/);
  const shortLoc = cityM ? cityM[1].trim() : locClean;
  const r = new Report({
    title: 'Étude d\'opération — ' + (cleanText(data.location || '') || 'Marchand de biens'),
    branding,
    headerRight: 'Étude d\'opération' + (shortLoc ? '  ·  ' + shortLoc : '')
  });

  const slug = (cleanText(data.location || '') || 'operation').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="etude-operation-${slug || 'mdb'}.pdf"`);
  r.doc.pipe(res);

  // ---- Page de garde ----
  drawCover(r, { kpis, data, verdict, date });

  // ---- Corps ----
  r.newPage();
  let num = 0;
  let dpeDrawn = !dpe;
  const analyseIdx = sections.findIndex(s => /analyse du bien|[ée]tat du bien|diagnostic/i.test(s.title || ''));
  const synthIdx = sections.findIndex(s => /synth[eè]se/i.test(s.title || ''));
  const dpeAfter = analyseIdx >= 0 ? analyseIdx : synthIdx >= 0 ? synthIdx : 0;

  sections.forEach((s, idx) => {
    const t = (s.title || '').toLowerCase();
    const first = s.blocks[0];
    // Synthèse : seule la prose de tête va dans l'encadré, le reste (sous-titres, tableaux) en rendu normal
    const cut = s.blocks.findIndex(x => x.type === 'heading' || x.type === 'table');
    const synthHead = cut < 0 ? s.blocks : s.blocks.slice(0, cut);
    const synthTail = cut < 0 ? [] : s.blocks.slice(cut);

    if (s.title) {
      let minNext = minHeightOf(r, first);
      if (/tableau financier|bilan/.test(t)) minNext = 200;
      if (/synth[eè]se/.test(t)) minNext = Math.min(r.calloutHeight({ paragraphs: blocksToCalloutParagraphs(synthHead) }) || 40, 200);
      if (/recommandation/.test(t) && verdict) minNext = 60;
      r.section(s.title.replace(/\s*💰\s*/g, ''), ++num, minNext);
    }

    if (/synth[eè]se/.test(t)) {
      const paras = blocksToCalloutParagraphs(synthHead);
      if (paras.length) r.callout({ paragraphs: paras, kind: 'info' });
      renderBlocks(r, synthTail);
    } else if (/tableau financier|bilan financier|plan de financement/.test(t)) {
      if (!drawFinancial(r, s)) renderBlocks(r, s.blocks);
    } else if (/recommandation/.test(t) && verdict) {
      const [fg, bg] = verdictColors(verdict.kind);
      const label = verdict.label;
      const lw = r.textWidth(label, 'B', 13) + 40;
      r.ensure(60);
      const y0 = r.y;
      r.doc.roundedRect(M.left, y0, lw, 32, 16).fill(bg);
      r.doc.circle(M.left + 16, y0 + 16, 4.5).fill(fg);
      r.font('B', 13, fg).text(label, M.left + 28, y0 + 8.5, { lineBreak: false });
      r.font('R', 9, C.slateMid).text(verdict.caption, M.left + lw + 14, y0 + 10.5, { width: W - lw - 14, lineBreak: false });
      r.y = y0 + 46;
      const rest = s.blocks.filter(x => x !== verdict.block);
      if (verdict.rest) r.paragraph(parseInline(verdict.rest.charAt(0).toUpperCase() + verdict.rest.slice(1)));
      renderBlocks(r, rest);
    } else if (/prix d['’]?\s?achat|marge vis[ée]e|offre/.test(t)) {
      renderBlocks(r, s.blocks, { highlight: row => row.some(c => /recommand/i.test(c)), paragraphsAsCallout: 'warning' });
    } else if (/[ée]tude de march[ée]|march[ée] local/.test(t)) {
      drawDVF(r, data.dvf);
      renderBlocks(r, s.blocks);
    } else {
      renderBlocks(r, s.blocks);
    }

    if (!dpeDrawn && idx === dpeAfter) {
      r.gap(4);
      drawDPE(r, dpe);
      dpeDrawn = true;
    }
  });
  if (!dpeDrawn) drawDPE(r, dpe);

  // ---- Mentions ----
  r.gap(10);
  r.ensure(80);
  r.doc.moveTo(M.left, r.y).lineTo(M.left + W, r.y).lineWidth(0.5).strokeColor(C.line).stroke();
  r.y += 10;
  r.font('SB', 7.5, C.slateMid).text('AVERTISSEMENT', M.left, r.y, { characterSpacing: 0.8 });
  r.y += 3;
  r.font('R', 7.5, C.muted).text(
    'Ce dossier est établi à titre indicatif, sur la base des informations transmises et des données publiques disponibles (DVF). Il ne constitue pas un conseil financier, juridique ou fiscal. Les montants de travaux sont des estimations à confirmer par des devis d\'entreprises. Une visite technique sur site et la validation par des professionnels (expert-comptable, notaire, établissement bancaire) restent indispensables avant toute décision d\'investissement.',
    M.left, r.y, { width: W, lineGap: 1.5 }
  );

  r.finalize({ coverPage: true });
}

module.exports = { generateMarchandPDF, _internals: { extractKPIs, extractDPE, extractVerdict, kpiDisplay } };
