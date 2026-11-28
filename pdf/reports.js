// ============================================================
// pdf/reports.js — Les 7 autres dossiers PDF sur le moteur commun
// ============================================================
// visite (achat / locatif), guide réparation, analyse d'annonce,
// chiffrage express, avis de valeur (agent, vendeur, acheteur, DVF).
// Même charte que le dossier marchand, sans aucune mention d'IA.

const {
  C, plainText, fmtEUR, fmtNumber, parseAmount, cleanText,
  findKV, findTableValue, findTableRow, findSectionTotal, kpiDisplay, pctDisplay, rangeDisplay, findPctInText,
  extractVerdict, extractGravity, renderBlocks, textCallout,
  produce, makeBranding, cityOf, slugify, Report
} = require('./core');

const surfaceTxt = s => (s && Number(s) > 0 ? fmtNumber(Number(s)) + ' m²' : null);
const dpeKpi = ctx => {
  if (!ctx.dpe) return { label: 'Classe DPE', value: null };
  return {
    label: 'Classe DPE',
    value: ctx.dpe.target ? `${ctx.dpe.current} → ${ctx.dpe.target}` : 'Classe ' + ctx.dpe.current,
    sub: ctx.dpe.target ? 'Actuelle → après travaux' : null
  };
};
const verdictIn = (re, captions) => ctx => {
  const s = ctx.sections.find(x => re.test(x.title || ''));
  const v = extractVerdict(s, captions);
  return v ? { ...v, section: s } : null;
};

// ------------------------------------------------------------
// Diagnostic de visite (achat) & investissement locatif
// ------------------------------------------------------------
function generateVisitePDF(data, res) {
  const isLocatif = data.visite_type === 'locatif';
  const city = cityOf(data.location);
  const title = isLocatif ? 'Étude d’investissement locatif' : 'Diagnostic de visite';
  const meta = [surfaceTxt(data.surface) && 'Surface : ' + surfaceTxt(data.surface)];
  if (data.prix_achat && Number(data.prix_achat) > 0) meta.push('Prix : ' + fmtEUR(Number(data.prix_achat)));
  if (isLocatif && data.loyer_vise && Number(data.loyer_vise) > 0) meta.push('Loyer visé : ' + fmtEUR(Number(data.loyer_vise)) + '/mois');

  const kpis = ctx => {
    const { kvs, blocks } = ctx;
    if (isLocatif) {
      const invest = findTableValue(blocks, /investissement total/i, 1) || findKV(kvs, /investissement total/i);
      const loyer = findKV(kvs, /loyer (mensuel|de march|estim)/i);
      const brut = pctDisplay(findKV(kvs, /rendement brut/i)) || findPctInText(ctx.analysis, /rendement brut/i);
      const net = pctDisplay(findKV(kvs, /rendement net/i)) || findPctInText(ctx.analysis, /rendement net/i);
      const cash = findTableValue(blocks, /cash.?flow net/i, 1);
      const netNeg = net && /^[−\-]/.test(net);
      return [
        { label: 'Investissement total', value: kpiDisplay(invest), sub: 'Achat + frais + travaux' },
        { label: 'Loyer estimé', value: kpiDisplay(loyer), sub: loyer ? 'Par mois, hors charges' : null },
        { label: 'Rendement brut', value: brut },
        { label: 'Rendement net', value: net, sub: cash ? 'Cash-flow ' + (kpiDisplay(cash) || cash) + '/mois' : null, tone: netNeg ? 'negative' : 'accent' }
      ];
    }
    const prix = data.prix_achat && Number(data.prix_achat) > 0 ? fmtEUR(Number(data.prix_achat)) : kpiDisplay(findKV(kvs, /prix (demand|affich|de vente)/i));
    const travaux = kpiDisplay(findKV(kvs, /budget (total )?travaux|total travaux/i));
    const offre = findTableRow(blocks, /recommand/i);
    return [
      { label: 'Prix affiché', value: prix },
      { label: 'Budget travaux estimé', value: travaux },
      { label: 'Offre conseillée', value: offre ? kpiDisplay(offre[1]) : null, sub: offre ? 'Scénario recommandé' : null, tone: 'accent' },
      dpeKpi(ctx)
    ];
  };

  produce(() => ({
    docTitle: title + (city ? ' — ' + city : ''),
    fileName: (isLocatif ? 'investissement-locatif' : 'visite') + '-renoexpert.pdf',
    branding: makeBranding(data.use_branding ? data.branding : null),
    headerRight: title + (city ? '  ·  ' + city : ''),
    cover: true,
    coverLabel: isLocatif ? 'Investissement locatif' : 'Analyse avant achat',
    eyebrow: isLocatif ? 'Rentabilité  ·  Fiscalité  ·  Conformité DPE' : 'Analyse du bien  ·  Travaux  ·  Négociation',
    title,
    location: cleanText(data.location || '') || null,
    meta,
    coverNote: isLocatif
      ? 'Projection établie sur la base des informations transmises et des loyers de marché observés. Montants exprimés en euros.'
      : 'Analyse établie à partir des photos et informations transmises. Montants exprimés en euros.',
    dropTitle: /diagnostic visite|fiche investissement|investissement locatif/i,
    kpis,
    badge: verdictIn(/verdict|recommandation|conclusion/i, isLocatif
      ? { positive: 'Investissement recommandé', warning: 'Possible sous conditions (travaux, prix)', negative: 'Rentabilité insuffisante en l’état' }
      : { positive: 'Achat recommandé', warning: 'Achat possible après négociation', negative: 'Achat déconseillé' }),
    dpe: { after: [/performance [ée]nerg|\bdpe\b/i, /[ée]tat (g[ée]n[ée]ral|du bien)/i] },
    offersRe: /prix d['’]?\s?achat|prix à proposer|offre/,
    handlers: [
      { re: /points? de vigilance|risques/, render: (r, s) => { renderBlocks(r, s.blocks); } }
    ],
    disclaimer: (isLocatif
      ? 'Les projections de loyer, de rendement et de fiscalité sont indicatives et ne constituent pas un conseil fiscal ou financier ; faites-les valider par un expert-comptable. '
      : '') + 'Ce document est établi à partir des photos et informations transmises. Il complète mais ne remplace pas une visite physique avec un professionnel (architecte, expert immobilier, diagnostiqueur certifié) ni les diagnostics réglementaires. Les montants de travaux sont des estimations à confirmer par des devis d’entreprises.'
  }), data, res);
}

// ------------------------------------------------------------
// Guide travaux / réparation  &  analyse d'annonce
// ------------------------------------------------------------
function generateReparationPDF(data, res) {
  if (data.type === 'annonce') return generateAnnoncePDF(data, res);
  const description = cleanText(data.description || '');

  const kpis = ctx => {
    const { blocks, sections } = ctx;
    const niveauSec = sections.find(s => /niveau requis/i.test(s.title || ''));
    let niveau = null;
    if (niveauSec) {
      const b = niveauSec.blocks.find(x => x.type === 'paragraph' || x.type === 'list');
      if (b) niveau = plainText(b.type === 'paragraph' ? b.text : b.items[0].text).replace(/^\[|\]$/g, '').split(/[.—–]/)[0].trim();
    }
    // Coûts : total de la sous-section (« Faire soi-même » / « Faire faire par un artisan »), sinon ligne du comparatif
    const DIY_RE = /soi-m[eê]me|diy|bricol/i;
    const PRO_RE = /faire faire|artisan|professionnel|entreprise/i;
    const diy = findSectionTotal(blocks, DIY_RE) || findTableValue(blocks, DIY_RE, 1) || findTableValue(blocks, /total mat[ée]riel/i);
    const pro = findSectionTotal(blocks, PRO_RE) || findTableValue(blocks, PRO_RE, 1) || findKV(ctx.kvs, /artisan|faire faire/i);
    const eco = findTableValue(blocks, /soi-m[eê]me|diy|bricol/i, 2);
    return [
      { label: 'Niveau requis', value: niveau ? cleanText(niveau) : null },
      { label: 'Coût en le faisant soi-même', value: kpiDisplay(diy), tone: 'accent', sub: eco && parseAmount(eco) ? 'Économie ' + kpiDisplay(eco) : null },
      { label: 'Coût avec un artisan', value: kpiDisplay(pro) }
    ];
  };

  produce(() => ({
    docTitle: 'Chiffrage travaux',
    fileName: 'chiffrage-travaux.pdf',
    branding: makeBranding(null),
    headerRight: 'Chiffrage travaux',
    cover: false,
    eyebrow: 'Diagnostic  ·  Coûts par poste  ·  Méthode',
    title: 'Chiffrage travaux',
    meta: [],
    badgeInTitle: true,
    kpis,
    badge: ctx => {
      const s = ctx.sections.find(x => /gravit/i.test(x.title || ''));
      const g = extractGravity(s);
      return g ? { ...g, section: s, coverPrefix: '' } : null;
    },
    intro: [
      description ? { title: 'Votre demande', lines: [description], kind: 'neutral' } : null,
      { title: 'À lire avant de commencer', kind: 'warning', bullets: true, lines: [
        'Coupez l’électricité et l’eau si nécessaire.',
        'Portez vos équipements de protection (gants, lunettes, masque).',
        'Aspirez le chantier à chaque étape : c’est essentiel pour la bonne adhérence.',
        'Vérifiez régulièrement l’alignement à la règle ou au laser.',
        'En cas de doute, faites appel à un professionnel.'
      ] }
    ].filter(Boolean),
    handlers: [
      { re: /s[ée]curit[ée]/, render: (r, s) => {
        const lines = [];
        s.blocks.forEach(b => {
          if (b.type === 'list') b.items.forEach(i => lines.push(i.text));
          else if (b.type === 'paragraph') lines.push(b.text);
        });
        if (!lines.length) return false;
        textCallout(r, { kind: 'warning', lines, bullets: true });
      } },
      { re: /comparatif|tableau r[ée]capitulatif/, render: () => false }
    ],
    offersRe: /comparatif/,
    closing: [{ title: 'Conseil pour réussir', kind: 'info', lines: [
      'Gardez ce guide à portée de main pendant les travaux et ne sautez aucune étape de sécurité. En cas de difficulté, n’hésitez pas à demander conseil à un professionnel.'
    ] }],
    disclaimer: 'Ce guide est fourni à titre indicatif. Respectez les notices et consignes de sécurité des fabricants. Pour toute intervention sur l’électricité, le gaz ou la structure, faites appel à un professionnel qualifié. Les prix sont des estimations à confirmer en magasin ou par devis.'
  }), data, res);
}

function generateAnnoncePDF(data, res) {
  const description = cleanText(data.description || '');
  const kpis = ctx => {
    const { kvs } = ctx;
    return [
      { label: 'Prix demandé', value: kpiDisplay(findKV(kvs, /prix (demand|affich|de vente|annonc)/i)) },
      { label: 'Budget travaux estimé', value: kpiDisplay(findKV(kvs, /budget (total )?travaux|total travaux|co[uû]t (total )?des travaux|travaux (estim|à pr[ée]voir)/i)) },
      { label: 'Valeur estimée', value: kpiDisplay(findKV(kvs, /valeur (estim|r[ée]elle|de march|v[ée]nale)|estimation (de )?(la )?valeur|prix (juste|de march)/i)), tone: 'accent' }
    ];
  };
  produce(() => ({
    docTitle: 'Analyse d’annonce immobilière',
    fileName: 'analyse-annonce.pdf',
    branding: makeBranding(null),
    headerRight: 'Analyse d’annonce immobilière',
    cover: false,
    eyebrow: 'Estimation de valeur  ·  Chiffrage des travaux',
    title: 'Analyse d’annonce immobilière',
    meta: [],
    badgeInTitle: true,
    dropTitle: /analyse/i,
    kpis,
    badge: verdictIn(/verdict|recommandation|conclusion|avis/i),
    dpe: { near: true, after: [/dpe|[ée]nerg/i, /[ée]tat/i] },
    intro: description && description !== 'Analyse d’annonce immobilière' && description !== "Analyse d'annonce immobilière"
      ? [{ title: 'Descriptif de l’annonce', lines: [description.length > 900 ? description.slice(0, 900) + '…' : description], kind: 'neutral' }] : [],
    synthRe: /synth[eè]se|en bref|r[ée]sum[ée]/,
    offersRe: /prix (d['’]?\s?achat|à proposer)|offre|n[ée]gociation/,
    closing: [{ title: 'Prochaines étapes', kind: 'info', lines: [
      'Avant toute offre : faites inspecter les postes identifiés comme urgents (toiture, charpente, installations), demandez le diagnostic assainissement s’il n’est pas fourni, et vérifiez le cadastre ainsi que l’état hypothécaire. Obtenez des devis d’artisans pour valider les montants de travaux avant de vous engager.'
    ] }],
    disclaimer: 'Ce rapport est une aide à la décision, pas une expertise certifiée. Il est établi à partir de l’annonce et des photos transmises ; il ne remplace ni une visite sur site ni l’avis d’un professionnel. Les estimations de travaux sont des ordres de grandeur.'
  }), data, res);
}

// ------------------------------------------------------------
// Chiffrage express
// ------------------------------------------------------------
function generateExpressPDF(data, res) {
  const kpiLabels = /^(estimation globale|estimation|niveau)/i;
  produce(() => ({
    docTitle: 'Chiffrage express',
    fileName: 'chiffrage-express.pdf',
    branding: makeBranding(null),
    headerRight: 'Chiffrage express',
    cover: false,
    eyebrow: 'Estimation rapide',
    title: 'Chiffrage express',
    meta: [],
    kpis: ctx => [
      { label: 'Estimation globale', value: kpiDisplay(findKV(ctx.kvs, /estimation/i)), tone: 'accent' },
      { label: 'Niveau de travaux', value: (findKV(ctx.kvs, /^niveau/i) || '').replace(/[\[\]]/g, '').trim() || null }
    ],
    // Les lignes reprises dans les chiffres clés ne sont pas répétées dans le corps
    filterBlocks: blocks => blocks.filter(b => !(b.type === 'paragraph' && Report.kvSplit(b.text) && kpiLabels.test(Report.kvSplit(b.text).label))),
    disclaimer: 'Estimation rapide et indicative, réalisée à partir de photos. Un chiffrage précis nécessite une visite et des devis d’artisans. Prix 2025-2026.'
  }), data, res);
}

// ------------------------------------------------------------
// Avis de valeur (agent) — complet, vendeur, acheteur, DVF
// ------------------------------------------------------------
function stripAgentOnlySections(analysis) {
  const sectionsToRemove = ['Cible acheteur', 'Stratégie de vente', 'Argumentaire pour les visites'];
  const out = [];
  let skip = false;
  for (const line of String(analysis || '').split('\n')) {
    if (/^#{1,3}\s/.test(line)) skip = sectionsToRemove.some(s => line.toLowerCase().includes(s.toLowerCase()));
    if (!skip) out.push(line);
  }
  return out.join('\n');
}

function agentReport(data, res, variant) {
  const b = data.branding || {};
  const nomAgence = cleanText(b.agence_nom || data.agence_nom || '') || null;
  const nomAgent = cleanText(b.agence_agent_nom || data.agent_nom || '') || null;
  const city = cityOf(data.location);
  const analysis = variant === 'vendeur' || variant === 'acheteur' ? stripAgentOnlySections(data.analysis) : data.analysis;
  const title = variant === 'acheteur' ? 'Présentation du bien' : 'Avis de valeur';
  const presented = [nomAgent, nomAgence].filter(Boolean).join(' — ');
  const meta = [
    presented && (variant === 'vendeur' ? 'Réalisé par ' : 'Présenté par ') + presented,
    surfaceTxt(data.surface) && 'Surface : ' + surfaceTxt(data.surface),
    b.agence_carte_t && 'Carte T : ' + cleanText(b.agence_carte_t)
  ];

  const kpis = ctx => {
    const { kvs, blocks } = ctx;
    const bas = findKV(kvs, /prix bas|fourchette basse|vente rapide/i);
    const haut = findKV(kvs, /prix haut|fourchette haute|optimis/i);
    let valeur = bas && haut ? rangeDisplay(bas, haut) : kpiDisplay(findKV(kvs, /prix (de march[ée] )?conseill|valeur (estim|v[ée]nale)|estimation/i));
    const tot = findTableRow(blocks, /^total\b/i);
    let travaux = null;
    if (tot) {
      const nums = tot.slice(1).filter(c => parseAmount(c) != null);
      travaux = nums.length >= 2 ? rangeDisplay(nums[0], nums[1]) : kpiDisplay(nums[0]);
    }
    if (!travaux) travaux = kpiDisplay(findKV(kvs, /budget (total )?travaux|total travaux/i));
    const dvf = data.dvf;
    const median = dvf && ((dvf.maison && dvf.maison.prix_m2_median) || (dvf.appartement && dvf.appartement.prix_m2_median));
    const m2 = data.prix_m2_agent && parseFloat(data.prix_m2_agent) > 0 ? parseFloat(data.prix_m2_agent) : null;
    const ref = median
      ? { label: 'Prix médian du secteur', value: fmtEUR(median) + '/m²', sub: 'Ventes réelles (DVF)' }
      : m2 ? { label: 'Prix de référence', value: fmtEUR(m2) + '/m²', sub: 'Prix au m² retenu' }
      : { label: 'Surface', value: surfaceTxt(data.surface) };
    return [
      { label: variant === 'acheteur' ? 'Prix de marché' : 'Valeur conseillée', value: valeur, tone: 'accent' },
      ref,
      { label: 'Budget travaux indicatif', value: travaux },
      dpeKpi(ctx)
    ];
  };

  const contact = [presented || nomAgence];
  if (b.agence_adresse) contact.push(cleanText(b.agence_adresse));
  if (b.agence_telephone) contact.push(cleanText(b.agence_telephone));
  if (b.agence_email) contact.push(cleanText(b.agence_email));
  if (b.agence_carte_t) contact.push('Carte professionnelle T : ' + cleanText(b.agence_carte_t));
  const closing = [];
  if (variant === 'vendeur') {
    closing.push({ title: 'Votre bien — synthèse', kind: 'neutral', lines: [
      presented ? 'Document remis par ' + presented + '.' : null,
      'Ce rapport évalue votre bien et les travaux recommandés avant mise en vente.',
      b.agence_telephone ? 'Contact : ' + cleanText(b.agence_telephone) : null
    ] });
  } else if (contact.filter(Boolean).length) {
    closing.push({ title: 'Contact', kind: 'neutral', lines: variant === 'acheteur'
      ? [contact[0], 'Pour planifier une visite ou obtenir plus d’informations.'].concat(contact.slice(1))
      : contact });
  }

  const slug = slugify(nomAgence, variant === 'acheteur' ? 'acheteur' : 'agent');
  const fileName = variant === 'acheteur' ? `rapport-bien-${slug}.pdf`
    : variant === 'vendeur' ? `avis-valeur-vendeur-${slug}.pdf` : `avis-valeur-${slug}.pdf`;

  produce(() => ({
    analysis,
    docTitle: title + (nomAgence ? ' — ' + nomAgence : ''),
    fileName,
    branding: makeBranding(b, nomAgence),
    headerRight: title + (city ? '  ·  ' + city : ''),
    cover: true,
    coverLabel: title,
    eyebrow: variant === 'acheteur' ? 'Fiche du bien  ·  Travaux  ·  Prix de marché' : 'Estimation immobilière  ·  Données de marché',
    title,
    location: cleanText(data.location || '') || null,
    meta,
    coverNote: 'Estimation établie à partir de la visite, des caractéristiques du bien et des ventes réelles du secteur. Montants exprimés en euros.',
    dropTitle: /fiche commerciale/i,
    kpis,
    dpe: { after: [/caract[ée]ristiques|technique/i, /pr[ée]sentation/i] },
    dvf: data.dvf ? { data: data.dvf, sectionRe: /prix de march|march[ée]|estimation/, prixM2Agent: data.prix_m2_agent, fallback: true } : null,
    closing,
    disclaimer: (variant === 'acheteur' ? 'Document' : 'Avis de valeur') + ' établi sur la base des éléments communiqués, des caractéristiques constatées et des données de marché disponibles (DVF). Il ne constitue pas une expertise immobilière au sens de la Charte de l’expertise en évaluation immobilière. Les montants de travaux sont indicatifs et à confirmer par des devis.'
  }), data, res);
}

const generateAgentPDF = (data, res) => agentReport(data, res, 'complet');
const generateAgentVendeurPDF = (data, res) => agentReport(data, res, 'vendeur');
const generateAgentAcheteurPDF = (data, res) => agentReport(data, res, 'acheteur');
const generateAvisValeurPDF = (data, res) => agentReport(data, res, 'complet');

module.exports = {
  generateVisitePDF,
  generateReparationPDF,
  generateExpressPDF,
  generateAgentPDF,
  generateAgentVendeurPDF,
  generateAgentAcheteurPDF,
  generateAvisValeurPDF
};
