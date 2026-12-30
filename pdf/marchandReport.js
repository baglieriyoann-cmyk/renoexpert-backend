// ============================================================
// pdf/marchandReport.js — Dossier d'opération Marchand de Biens
// ============================================================
// Entrée : texte Markdown de l'analyse (prompt PROMPTS.marchand) +
// données du formulaire. Aucune logique métier n'est recalculée :
// on structure et on met en forme ce que l'analyse contient.

const {
  Report, C, M, W, parseInline, plainText,
  fmtEUR, fmtNumber, parseAmount, cleanText,
  findKV, kpiDisplay, extractVerdict, renderBlocks,
  produce, makeBranding, cityOf, slugify
} = require('./core');

function extractKPIs(ctx) {
  const finance = ctx.data.finance;
  if (finance && finance.complete) return verifiedKPIs(ctx.data, finance);
  return fallbackKPIs(ctx);
}

// Chiffres de couverture : uniquement le calcul commun (même objet que les tableaux)
function verifiedKPIs(data, finance) {
  const works = finance.works;
  const vise = Number(data.prix_revente_vise) > 0 ? 'Visé : ' + fmtEUR(Number(data.prix_revente_vise)) : null;
  return [
    { label: 'Prix d’achat', value: fmtEUR(finance.purchase) },
    { label: works.labourPaid ? 'Travaux retenus' : 'Matériaux retenus', value: works.retained ? fmtEUR(works.retained) : null,
      sub: works.materialsEstimate != null ? 'Estimé : ' + fmtEUR(works.materialsEstimate) : null, emptyText: 'Voir le détail' },
    { label: 'Revente estimée', value: fmtEUR(finance.revenue), sub: vise },
    { label: 'Marge brute', value: fmtEUR(finance.margin), sub: 'Rentabilité ' + fmtNumber(finance.rate, 1) + ' %', tone: finance.margin < 0 ? 'negative' : 'accent' }
  ];
}

function fallbackKPIs(ctx) {
  const { kvs, blocks, data } = ctx;
  const prixKV = findKV(kvs, /^prix (d['’]\s?)?achat\b/i, /propos|max|plafond/i);
  const prix = prixKV || (data.prix_demande ? String(data.prix_demande) + ' €' : null);

  let travaux = findKV(kvs, /budget (total )?travaux|total travaux|co[uû]t (total )?des travaux/i);
  if (!travaux) {
    const mat = parseAmount(findKV(kvs, /travaux mat[ée]riaux|^mat[ée]riaux total/i));
    const mo = parseAmount(findKV(kvs, /travaux main|^main d['’]\s?[œo]e?uvre total/i));
    if (mat != null && mo != null) travaux = fmtEUR(mat + mo);
  }
  if (!travaux) {
    for (const b of blocks) {
      if (b.type !== 'table' || !/poste/i.test(plainText(b.header[0] || ''))) continue;
      // Jamais un sous-total ni un poste isolé
      const tot = b.rows.find(r => /^(total|budget total)\b/i.test(plainText(r[0])));
      if (tot) { travaux = plainText(tot[tot.length - 1]); break; }
    }
  }
  const revente = findKV(kvs, /revente r[ée]aliste/i) || findKV(kvs, /prix de revente|revente estim|valeur apr[eè]s travaux|chiffre d['’]affaires/i, /ajustement/i);
  const marge = findKV(kvs, /^marge brute|^marge nette|^marge\b/i);
  const renta = findKV(kvs, /rentabilit[ée]|taux de marge/i);
  const margeValue = parseAmount(marge);
  // Contrôle financier demandé mais incomplet : aucune marge n'est mise en avant
  const vise = Number(data.prix_revente_vise) > 0 ? 'Visé : ' + fmtEUR(Number(data.prix_revente_vise)) : null;
  const margeCard = !data.finance
    ? { value: kpiDisplay(marge), sub: renta ? 'Rentabilité ' + cleanText(renta.replace(/\([^)]*\)/g, '').trim()) : null,
        tone: margeValue != null && margeValue < 0 ? 'negative' : 'accent' }
    : { value: null, emptyText: 'À vérifier' };
  return [
    { label: 'Prix d’achat', value: kpiDisplay(prix) },
    { label: 'Budget travaux estimé', value: kpiDisplay(travaux) },
    { label: 'Revente estimée', value: kpiDisplay(revente), sub: vise, emptyText: vise || 'Voir le détail' },
    { label: 'Marge estimée', ...margeCard }
  ];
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

  const shortLabel = l => l.replace(/\s*\(([^)]{10,})\)/g, '').trim();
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


function generateMarchandPDF(data, res) {
  const city = cityOf(data.location);
  const meta = [];
  if (data.mb_societe) meta.push('Porteur du projet : ' + cleanText(data.mb_societe));
  if (data.surface && Number(data.surface) > 0) meta.push('Surface totale : ' + fmtNumber(Number(data.surface)) + ' m²');
  if (data.nb_lots && Number(data.nb_lots) > 1) meta.push(data.nb_lots + ' lots');

  produce(() => ({
    docTitle: 'Étude d’opération — ' + (cleanText(data.location || '') || 'Marchand de biens'),
    fileName: 'etude-operation-' + slugify(data.location, 'mdb') + '.pdf',
    branding: makeBranding(data.branding, data.mb_societe),
    headerRight: 'Étude d’opération' + (city ? '  ·  ' + city : ''),
    cover: true,
    coverLabel: 'Dossier d’opération',
    eyebrow: 'Marchand de biens  ·  Article 1115 du CGI',
    title: 'Étude d’opération',
    location: cleanText(data.location || '') || 'Adresse non précisée',
    meta,
    coverNote: 'Régime des marchands de biens (art. 1115 du CGI) : engagement de revente sous 5 ans, droits d’enregistrement réduits (frais d’acquisition d’environ 3 %). Montants exprimés en euros.',
    dropTitle: /dossier|marchand de biens/i,
    kpis: extractKPIs,
    badge: ctx => {
      const s = ctx.sections.find(x => /recommandation|conclusion|avis final/i.test(x.title || ''));
      const v = extractVerdict(s, {
        positive: 'Opération recommandée',
        warning: 'Opération viable sous réserve de négociation du prix',
        negative: 'Opération déconseillée en l’état'
      });
      // Sécurité : jamais d'avis favorable sur la couverture si les chiffres ne sont pas vérifiés
      const finance = ctx.data.finance;
      if (v && v.kind !== 'negative' && finance && !(finance.complete && finance.textVerified)) Object.assign(v, { label: 'Avis à confirmer', kind: 'warning' });
      if (v && v.kind !== 'negative' && finance && finance.complete) v.caption = 'Sous réserve des points à confirmer avant toute offre';
      if (v && /^Avis à confirmer/i.test(v.label)) Object.assign(v, { caption: 'Chiffres à vérifier avant toute décision', coverPrefix: '' });
      return v ? { ...v, section: s } : null;
    },
    dpe: { after: [/analyse du bien|[ée]tat du bien|diagnostic/i, /synth[eè]se/i] },
    dvf: { data: data.dvf, sectionRe: /[ée]tude de march[ée]|march[ée] local/ },
    synthRe: /synth[eè]se/,
    offersRe: /prix d['’]?\s?achat|marge vis[ée]e|offre/,
    handlers: [
      { re: /tableau financier|bilan financier|plan de financement/, minNext: 200, render: (r, s) => drawFinancial(r, s) }
    ],
    disclaimer: 'Ce dossier est établi à titre indicatif, sur la base des informations transmises et des données publiques disponibles (DVF). Il ne constitue pas un conseil financier, juridique ou fiscal. Les montants de travaux sont des estimations à confirmer par des devis d’entreprises. Une visite technique sur site et la validation par des professionnels (expert-comptable, notaire, établissement bancaire) restent indispensables avant toute décision d’investissement.'
  }), data, res);
}

module.exports = { generateMarchandPDF };
