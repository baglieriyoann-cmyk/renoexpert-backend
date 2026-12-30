// Contrôle prudent des chiffres d'un rapport marchand.
// N'intervient que sur une section financière structurée en listes Markdown
// et un tableau de scénarios dont les colonnes indiquent explicitement les sorties.

function stripMarkdown(value) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, '')
    .replace(/\*\*|__|\*|_|`/g, '')
    .replace(/[\u00a0\u202f\u2009]/g, ' ')
    .trim();
}

function normalize(value) {
  return stripMarkdown(value).toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function heading(line) {
  const h = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
  if (h) return { level: h[1].length, title: stripMarkdown(h[2]) };
  const bold = line.trim().match(/^\*\*([^*]{2,80})\*\*\s*:?\s*$/);
  return bold ? { level: 4, title: stripMarkdown(bold[1]) } : null;
}

function sections(lines) {
  const out = [];
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const h = heading(lines[i]);
    if (h && h.level <= 2) {
      if (current) current.end = i;
      current = { title: h.title, start: i + 1, end: lines.length };
      out.push(current);
    }
  }
  return out;
}

function category(title) {
  const t = normalize(title);
  if (/cout|depense|emploi/.test(t)) return 'costs';
  if (/revenu|recette|ressource|vente/.test(t)) return 'revenues';
  if (/marge|resultat|rentab/.test(t)) return 'margin';
  return null;
}

function parseKvLine(line) {
  const m = line.match(/^(\s*(?:[-*+•]|\d+[.)])\s+)(.*?)(\s*:\s*)(.*?)(\s*)$/);
  if (!m) return null;
  const label = stripMarkdown(m[2]);
  if (label.length < 2 || label.length > 70) return null;
  return { label, value: stripMarkdown(m[4]), raw: m, line };
}

function parseMoney(value, allowApproximation = false) {
  let text = stripMarkdown(value);
  if (allowApproximation) {
    const approx = text.match(/^(?:≈|~|env\.?\s+|environ\s+|autour de\s+)?\s*/i);
    if (approx) text = text.slice(approx[0].length).trim();
  }
  const m = text.match(/^([−-]\s*)?(\d{1,3}(?:[ .]\d{3})+|\d+)(?:,(\d+))?\s*(€|EUR|euros?)$/i);
  if (!m) return null;
  const amount = Number(m[2].replace(/[ .]/g, '') + (m[3] ? '.' + m[3] : '')) * (m[1] ? -1 : 1);
  return Number.isFinite(amount) ? { amount } : null;
}

// Montant d'une ligne du bilan : tolère « ≈ » et un commentaire entre parenthèses ou après un tiret.
// Une fourchette ou tout autre texte reste refusé.
function parseLineMoney(value) {
  const text = stripMarkdown(value)
    .replace(/\s*\([^()]*\)\s*$/, '')
    .replace(/\s+[—–]\s+\D.*$/, '')
    .replace(/\s+(?:HT|TTC)$/i, '');
  return parseMoney(text, true);
}

function money(value) {
  const rounded = Math.round(value);
  const sign = rounded < 0 ? '−' : '';
  const digits = String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return sign + digits + ' €';
}

function percent(value) {
  const rounded = Math.round(value * 10) / 10;
  return rounded.toFixed(1).replace('.', ',') + ' %';
}

function wrapLike(original, replacement, isListValue = false, rawLabel = '') {
  const trimmed = original.trim();
  const lead = original.match(/^\s*/)[0];
  const trail = original.match(/\s*$/)[0];
  if (/^\*\*.*\*\*$/.test(trimmed)) return lead + '**' + replacement + '**' + trail;
  if (/^__.*__$/.test(trimmed)) return lead + '__' + replacement + '__' + trail;
  if (isListValue && /^\*\*\s*/.test(trimmed) && /^\*\*/.test(rawLabel) && !/\*\*\s*$/.test(rawLabel)) {
    return lead + '** ' + replacement + trail;
  }
  return lead + replacement + trail;
}

function replaceKvValue(parsed, replacement) {
  const m = parsed.raw;
  return m[1] + m[2] + m[3] + wrapLike(m[4], replacement, true, m[2]) + m[5];
}

function splitPipeRow(line) {
  const first = line.indexOf('|');
  if (first < 0) return null;
  const last = line.lastIndexOf('|');
  const hasLeading = /^\s*\|/.test(line);
  const hasTrailing = /\|\s*$/.test(line);
  const start = hasLeading ? line.indexOf('|') + 1 : first;
  const end = hasTrailing ? last : line.length;
  const prefix = line.slice(0, start);
  const suffix = hasTrailing ? line.slice(last) : '';
  const body = line.slice(start, end);
  const cells = [];
  let cellStart = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '|' && body[i - 1] !== '\\') {
      cells.push(body.slice(cellStart, i));
      cellStart = i + 1;
    }
  }
  cells.push(body.slice(cellStart));
  return { prefix, suffix, cells, render(next) { return prefix + next.join('|') + suffix; } };
}

function isSeparatorRow(line) {
  const row = splitPipeRow(line);
  return !!row && row.cells.length > 1 && row.cells.every(c => /^\s*:?-{2,}:?\s*$/.test(c));
}

function findScenarioTable(lines, section) {
  const candidates = [];
  for (let i = section.start; i < section.end; i++) {
    const header = splitPipeRow(lines[i]);
    if (!header || i + 1 >= section.end || !isSeparatorRow(lines[i + 1])) continue;
    const names = header.cells.map(normalize);
    const findColumn = re => names.reduce((found, name, index) => re.test(name) ? (found === null ? index : -2) : found, null);
    const cols = {
      scenario: findColumn(/^scenario$/),
      purchase: findColumn(/^prix d.?achat(?: propose)?$|^prix achat$/),
      total: findColumn(/cout total|total (?:des )?couts?|investissement total|cout de revient/),
      gross: findColumn(/marge brute(?: resultante)?/),
      rate: findColumn(/rentabilite|taux de rentabilite/)
    };
    const required = [cols.scenario, cols.purchase, cols.gross, cols.rate];
    const validTotal = cols.total === null || (Number.isInteger(cols.total) && cols.total >= 0 && !required.includes(cols.total));
    if (required.every(index => Number.isInteger(index) && index >= 0) &&
        new Set(required).size === required.length && validTotal &&
        header.cells.length >= 4) {
      candidates.push({ headerIndex: i, separatorIndex: i + 1, columns: cols });
    }
  }
  if (candidates.length !== 1) return null;
  const table = candidates[0];
  table.rows = [];
  for (let i = table.separatorIndex + 1; i < section.end && lines[i].includes('|'); i++) {
    if (!lines[i].trim() || isSeparatorRow(lines[i])) continue;
    const row = splitPipeRow(lines[i]);
    if (!row || row.cells.length !== splitPipeRow(lines[table.headerIndex]).cells.length) return null;
    table.rows.push({ index: i, row });
  }
  return table.rows.length ? table : null;
}

const MONEY_TOKEN = /(?:≈|~)?\s*[−-]?\s*(?:\d{1,3}(?:[ \u00a0\u202f.]\d{3})+|\d+)(?:,\d+)?\s*(?:€|EUR\b|euros?\b)/i;
const PERCENT_TOKEN = /[−-]?\d+(?:[,.]\d+)?\s*%/i;

function replaceAfterLabel(line, labelPattern, replacement, tokenPattern) {
  const flags = labelPattern.flags.includes('g') ? labelPattern.flags : labelPattern.flags + 'g';
  const matches = [...line.matchAll(new RegExp(labelPattern.source, flags))];
  if (!matches.length) return { line, found: false, ok: true };
  if (matches.length !== 1) return { line, found: true, ok: false };
  const start = matches[0].index + matches[0][0].length;
  const tail = line.slice(start);
  const token = tail.match(tokenPattern);
  if (!token) return { line, found: true, ok: false };
  const next = line.slice(0, start) + wrapLike(token[0], replacement) + tail.slice(token.index + token[0].length);
  return { line: next, found: true, ok: true };
}

function containsMoney(line, expected) {
  const values = [...line.matchAll(new RegExp(MONEY_TOKEN.source, 'gi'))];
  return values.some(match => {
    const parsed = parseMoney(match[0], true);
    return parsed && Math.abs(parsed.amount - expected) < 0.5;
  });
}

function updateNarrative(lines, protectedIndexes, base, scenarios) {
  const output = lines.slice();
  let verified = true;
  const baseCostLabel = /(?:co[uû]ts?\s+tot(?:al|aux)|total\s+des\s+co[uû]ts?)\s*[:=]\s*/i;
  const baseGrossLabel = /marge\s+brute\s*[:=]\s*/i;
  const baseRateLabel = /(?:taux\s+de\s+)?rentabilit[ée]\s*[:=]\s*/i;
  const scenarioCostLabel = /co[uû]t\s+total(?:\s+de\s+l['’]op[ée]ration)?\s*(?::|=|est(?:\s+de)?\s*)/i;
  const scenarioGrossLabel = /marge(?:\s+(?:brute|estim[ée]e?))?\s*(?::|=|est(?:im[ée]e)?\s+(?:de|à)|tombe\s+à|descend(?:ra)?\s+sous)\s*/i;
  const scenarioRateLabel = /(?:taux\s+de\s+)?rentabilit[ée]\s*(?::|=|est(?:im[ée]e)?\s+(?:de|à)|atteint\s*)\s*/i;

  lines: for (let i = 0; i < output.length; i++) {
    if (protectedIndexes.has(i) || output[i].includes('|')) continue;
    let line = output[i];
    const scenarioMatches = scenarios.filter(s => containsMoney(line, s.purchase));
    if (scenarioMatches.length > 1) {
      if (scenarioCostLabel.test(line) || scenarioGrossLabel.test(line) || scenarioRateLabel.test(line)) { verified = false; continue; }
    }
    if (scenarioMatches.length === 1) {
      const scenario = scenarioMatches[0];
      for (const [pattern, value, token] of [
        [scenarioCostLabel, money(scenario.cost), MONEY_TOKEN],
        [scenarioGrossLabel, money(scenario.margin), MONEY_TOKEN],
        [scenarioRateLabel, percent(scenario.rate), PERCENT_TOKEN]
      ]) {
        const replaced = replaceAfterLabel(line, pattern, value, token);
        if (!replaced.ok) { verified = false; continue lines; }
        line = replaced.line;
      }
    } else {
      for (const [pattern, value] of [[baseCostLabel, money(base.cost)], [baseGrossLabel, money(base.margin)]]) {
        const replaced = replaceAfterLabel(line, pattern, value, MONEY_TOKEN);
        if (!replaced.ok) { verified = false; continue lines; }
        line = replaced.line;
      }
      const rate = replaceAfterLabel(line, baseRateLabel, percent(base.rate), PERCENT_TOKEN);
      if (!rate.ok) { verified = false; continue; }
      line = rate.line;
      const gross = baseGrossLabel.exec(line);
      if (gross) {
        const afterLabel = gross.index + gross[0].length;
        const amount = line.slice(afterLabel).match(MONEY_TOKEN);
        if (amount) {
          const afterAmount = afterLabel + amount.index + amount[0].length;
          const tail = line.slice(afterAmount);
          const parenthesized = tail.match(/^(\s*\(\s*)([−-]?\d+(?:[,.]\d+)?\s*%)(\s*\))/);
          if (parenthesized) {
            const start = afterAmount + parenthesized[1].length;
            line = line.slice(0, start) + percent(base.rate) + line.slice(start + parenthesized[2].length);
          }
        }
      }
    }
    output[i] = line;
  }
  return { lines: output, verified };
}

// Lit les postes de la section financière, qu'ils soient en liste ou en tableau.
function collectGroups(lines, financial) {
  const groups = { costs: [], revenues: [], margin: [] };
  let current = null;
  for (let i = financial.start; i < financial.end; i++) {
    const h = heading(lines[i]);
    if (h && h.level > 2) { current = category(h.title); continue; }
    const header = lines[i].includes('|') && i + 1 < financial.end && isSeparatorRow(lines[i + 1]) ? splitPipeRow(lines[i]) : null;
    if (header) {
      const names = header.cells.map(normalize);
      const target = current || (/indicateur/.test(names[0]) ? 'margin' : null);
      let column = names.findIndex((n, k) => k > 0 && /montant|valeur|resultat/.test(n));
      if (column < 0) column = 1;
      for (i += 2; i < financial.end && lines[i].includes('|'); i++) {
        if (!target || isSeparatorRow(lines[i])) continue;
        const row = splitPipeRow(lines[i]);
        if (!row || row.cells.length !== header.cells.length) return { error: 'Ligne de tableau financier illisible.' };
        const label = stripMarkdown(row.cells[0]);
        const value = stripMarkdown(row.cells[column]);
        if (!label || (!value && !row.cells.slice(1).some(c => stripMarkdown(c)))) continue;
        if (/ajustement|justification/i.test(label)) continue;
        const edit = (at, text) => { const cells = row.cells.slice(); cells[at] = ' ' + wrapLike(cells[at].trim(), text) + ' '; return row.render(cells); };
        groups[target].push({ label, value, index: i, replace: text => edit(column, text), relabel: text => edit(0, text) });
      }
      i--;
      continue;
    }
    if (!current) continue;
    if (lines[i].includes('|')) return { error: 'Tableau imbriqué non reconnu dans la section financière.' };
    if (!/^\s*(?:[-*+•]|\d+[.)])\s+/.test(lines[i])) continue;
    const item = parseKvLine(lines[i]);
    if (!item) return { error: 'Ligne financière sans paire libellé/montant lisible.' };
    if (/ajustement|justification/i.test(item.label)) {
      if (/[€]|\bEUR\b|euros?\b/i.test(item.value)) return { error: 'Une ligne d’ajustement monétaire exclue du tableau ne peut pas être recalculée sûrement.' };
      continue;
    }
    const m = item.raw;
    groups[current].push({ ...item, index: i, replace: text => replaceKvValue(item, text), relabel: text => m[1] + text + m[3] + m[4] + m[5] });
  }
  return { groups };
}

const bareLabel = label => normalize(label).replace(/\s*\([^()]*\)\s*$/, '').trim();

// Travaux : estimation détaillée du rapport (matériaux et main-d'œuvre théorique)
function estimateWorks(lines) {
  const explicit = re => {
    for (const line of lines) {
      const item = parseKvLine(line);
      if (item && re.test(normalize(item.label))) { const v = parseLineMoney(item.value); if (v) return v.amount; }
    }
    return null;
  };
  const fromTables = re => {
    let sum = 0, found = false;
    for (let i = 0; i + 1 < lines.length; i++) {
      if (!lines[i].includes('|') || !isSeparatorRow(lines[i + 1])) continue;
      const names = splitPipeRow(lines[i]).cells.map(normalize);
      const column = names.findIndex(n => re.test(n));
      if (column < 0 || !/poste/.test(names[0])) continue;
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) {
        const row = splitPipeRow(lines[i]);
        // Seule une ligne qui commence par « Total » en est une (« … (82 m² total) » est un poste)
        if (!row || /^(?:sous[- ]?total|total)\b/.test(normalize(row.cells[0]))) continue;
        const v = parseLineMoney(row.cells[column] || '');
        if (v) { sum += v.amount; found = true; }
      }
    }
    return found ? sum : null;
  };
  const materials = explicit(/^(?:total )?materiaux(?: total)?$|^travaux materiaux total$/) ?? fromTables(/materiaux/);
  const labour = explicit(/^(?:total )?main d.?(?:oe|œ)uvre(?: total| theorique)?$/) ?? fromTables(/main d.?(?:oe|œ)uvre/);
  return { materials, labour };
}

const maxPurchase = (amount, fixed, feeRate) => Math.floor((amount - fixed) / (1 + feeRate / 100) + 1e-6);

const FLATTERING_NOTE = 'Le texte initial annonçait un résultat plus favorable que le calcul.';
const SENTENCES = /(?<=[.!?;])\s+/;
const LINE_PREFIX = /^\s*(?:>\s*|(?:[-*+•]|\d+[.)])\s+)?(?:[🟢🟡🔴🟠]\s*)?/u;
const CONDITIONAL = /\bsi\b|\bs['’]il|en cas|au[- ]del[àa]|seuil|vis[ée]e?\b|minimale|cible|objectif|souhait/i;
const moneyValues = text => [...text.matchAll(new RegExp(MONEY_TOKEN.source, 'gi'))].map(m => parseMoney(m[0], true)?.amount).filter(v => v != null);
const percentValues = text => [...text.matchAll(/([−-]?\d+(?:[,.]\d+)?)\s*%/g)].map(m => Number(m[1].replace('−', '-').replace(',', '.')));

// Toute phrase qui donne une marge ou une rentabilité doit reprendre le calcul commun
// Avec une marge économique positive, ces annonces sont fausses dès que le paragraphe parle de main-d'œuvre
const LOSS = /(?:pas|non|plus|peu)\s+(?:\S+\s+)?rentable|à perte|déficitaire|marge(?:\s+(?:brute|nette|économique))?\s+(?:(?:serait|deviendrait|devient|devenait|tomberait|passerait)\s+(?:en\s+)?)?négative|ne serait (?:pas|plus) viable/i;
const LABOUR_TOPIC = /main[- ]d.{0,2}(?:oe|œ)uvre|sans cette [ée]conomie|artisans?(?![\wÀ-ÿ])/i;
const LABOUR_INCLUDED = /(?:en\s+)?(?:incluant|y compris|comprenant)\s+(?:la\s+)?(?:valeur de (?:la\s+)?)?main[- ]d.{0,2}(?:oe|œ)uvre(?:\s+[ée]conomis[ée]e)?/i;

function alignSentences(lines, protectedIndexes, facts) {
  let verified = true;
  const summary = `Marge brute prévisionnelle : ${money(facts.margin)} pour un coût total de ${money(facts.cost)} et une revente estimée de ${money(facts.revenue)} (rentabilité ${percent(facts.rate)}).`;
  const economic = facts.economic;
  let summarized = false;
  const output = lines.map((line, i) => {
    if (protectedIndexes.has(i) || line.includes('|') || /^\s*#/.test(line)) return line;
    const prefix = line.match(LINE_PREFIX)[0];
    let changed = false;
    const kept = [];
    for (let sentence of line.slice(prefix.length).split(SENTENCES)) {
      // Le taux payé sans main-d'œuvre ne peut pas être dit « main-d'œuvre incluse »
      if (economic && LABOUR_INCLUDED.test(sentence) && percentValues(sentence).some(v => Math.abs(v - facts.rate) <= 0.55)) {
        sentence = sentence.replace(LABOUR_INCLUDED, 'hors main-d’œuvre, non payée');
        changed = true;
      }
      if (economic && economic.margin > 0 && LABOUR_TOPIC.test(line) && LOSS.test(sentence)) {
        kept.push(`Avec la main-d’œuvre théorique (${money(economic.labour)}) valorisée, la marge resterait positive : ${money(economic.margin)} (${percent(economic.rate)} des coûts) ; la rentabilité affichée est une rentabilité de trésorerie.`);
        changed = true;
        continue;
      }
      const amounts = moneyValues(sentence);
      let rates = percentValues(sentence);
      if (economic && rates.length === 1 && /[ée]conomique/i.test(sentence) && amounts.some(v => Math.abs(v - economic.margin) < 0.5) &&
          Math.abs(rates[0] - economic.rate) > 0.55) {
        sentence = sentence.replace(/[−-]?\d+(?:[,.]\d+)?\s*%/, percent(economic.rate));
        rates = percentValues(sentence);
        changed = true;
      }
      const result = /\bmarge\b|rentabilit[ée]|b[ée]n[ée]fice|plus[- ]value nette/i.test(sentence);
      const cost = /co[uû]t\s+(?:total|de l['’]op[ée]ration)/i.test(sentence);
      if ((!result && !cost) || (!amounts.length && !rates.length)) { kept.push(sentence); continue; }
      const scenario = facts.scenarios.filter(s => amounts.some(v => Math.abs(v - s.purchase) < 0.5));
      const near = (list, value, gap) => list.some(v => Math.abs(v - value) <= gap);
      const pool = scenario.length === 1 && scenario[0].purchase !== facts.purchase
        ? { money: [scenario[0].purchase, scenario[0].cost, scenario[0].margin, facts.revenue], rates: [scenario[0].rate] }
        : { money: [facts.cost, facts.margin, facts.revenue, facts.purchase, ...facts.amounts], rates: [facts.rate, ...facts.percents] };
      if (CONDITIONAL.test(sentence) || /[ée]conomique|main[- ]d.{0,2}(?:oe|œ)uvre|revente (?:à|de) /i.test(sentence)) {
        pool.money.push(...facts.references.money);
        pool.rates.push(...facts.references.rates);
      }
      if (amounts.every(v => near(pool.money, v, 0.5)) && rates.every(v => near(pool.rates, v, 0.55))) { kept.push(sentence); continue; }
      // « (si l’on valorise la main-d’œuvre) » ne rend pas hypothétique le montant annoncé
      if (CONDITIONAL.test(sentence.replace(/\([^)]*\)/g, ''))) { verified = false; kept.push(sentence); continue; }
      changed = true;
      const unknownAmounts = amounts.filter(v => !near(pool.money, v, 0.5));
      const flattering = rates.some(v => v > facts.rate + 0.55) || unknownAmounts.some(v => (result ? v > facts.margin : v < facts.cost));
      if (economic && scenario.length !== 1 && /[ée]conomique|main[- ]d.{0,2}(?:oe|œ)uvre/i.test(sentence)) {
        const both = `Marge brute au prix demandé : ${money(facts.margin)} en trésorerie, ${money(economic.margin)} (${percent(economic.rate)} des coûts) en comptant la main-d’œuvre théorique.`;
        if (!kept.includes(both)) kept.push(both);
      } else {
        if (!summarized) kept.push(summary);
        summarized = true;
      }
      // Annonce plus favorable que le calcul : corrigée, mais l’avis reste à confirmer
      if (flattering && !kept.includes(FLATTERING_NOTE)) kept.push(FLATTERING_NOTE);
    }
    return changed ? prefix + kept.join(' ').replace(/; (Avec|Marge) /g, (m, word) => '; ' + word.toLowerCase() + ' ') : line;
  });
  return { lines: output, verified };
}

const BLOCK_TITLE = 'Repères calculés';

function removeBlock(markdown) {
  const lines = markdown.split('\n');
  const start = lines.findIndex(l => l.trim() === '### ' + BLOCK_TITLE);
  if (start < 0) return markdown;
  let end = start + 1;
  while (end < lines.length && !/^#{1,3}\s/.test(lines[end])) end++;
  lines.splice(start, end - start);
  return lines.join('\n');
}

function incomplete(original, reason) {
  return { analysis: original, complete: false, reason };
}

// Intérêts (remboursement en fin de prêt) d’après la ligne « Financement » du rapport
function statedInterest(lines) {
  for (let index = 0; index < lines.length; index++) {
    if (lines[index].includes('|') || !/financement/i.test(lines[index])) continue;
    const text = lines[index].replace(/[*_~≈]/g, '');
    const months = text.match(/(\d{1,2})\s*mois/i);
    const rate = text.match(/(\d+(?:[,.]\d+)?)\s*%/);
    const amount = text.match(/emprunt[^€\d]{0,30}(\d[\d\s]*)€/i);
    if (!months || !rate || !amount) continue;
    const borrowed = Number(amount[1].replace(/\s/g, ''));
    const interest = Math.round(borrowed * Number(rate[1].replace(',', '.')) / 100 * Number(months[1]) / 12);
    if (interest > 0) return { index, interest };
  }
  return null;
}

const amountPattern = value => new RegExp('(?<![\\d,.])' + String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, '\\s?') + '\\s?€', 'g');

function recalculateMerchantFinancials(markdown, { prix_demande, prix_revente_vise } = {}) {
  const original = removeBlock(String(markdown == null ? '' : markdown));
  if (!original.trim()) return incomplete(original, 'Analyse Markdown absente.');
  const lines = original.split('\n');
  const allSections = sections(lines);
  const financeSections = allSections.filter(s => /tableau financier|bilan financier|plan de financement/i.test(normalize(s.title)));
  let scenarioSections = allSections.filter(s => /scenario|prix d.?achat.*(?:marge|negociation)/i.test(normalize(s.title)));
  if (scenarioSections.length > 1) scenarioSections = scenarioSections.filter(s => /prix d.?achat/.test(normalize(s.title)));
  if (financeSections.length !== 1 || scenarioSections.length !== 1) {
    return incomplete(original, 'Section financière ou section de scénarios absente ou ambiguë.');
  }

  const financial = financeSections[0];
  const { groups, error } = collectGroups(lines, financial);
  if (error) return incomplete(original, error);

  const isTotal = label => /^(?:sous[- ]?total|total|budget total|cout total)\b/i.test(normalize(label));
  const costTotals = groups.costs.filter(item => isTotal(item.label));
  const costItems = groups.costs.filter(item => !isTotal(item.label));
  const revenueTotals = groups.revenues.filter(item => isTotal(item.label));
  const revenueItems = groups.revenues.filter(item => !isTotal(item.label));
  if (costTotals.length !== 1 || costItems.length < 2 || revenueItems.length < 1 || revenueTotals.length > 1) {
    return incomplete(original, 'Postes de coûts, total ou revenus insuffisamment structurés.');
  }

  const parsedCosts = [];
  for (const item of costItems) {
    const parsed = parseLineMoney(item.value);
    if (!parsed || parsed.amount < 0) return incomplete(original, 'Montant de coût absent, négatif ou ambigu.');
    parsedCosts.push({ ...item, amount: parsed.amount });
  }
  const purchases = parsedCosts.filter(item => /^prix d.?achat$|^prix achat$/.test(bareLabel(item.label)));
  if (purchases.length !== 1 || purchases[0].amount <= 0) return incomplete(original, 'Prix d’achat de référence absent ou ambigu.');
  const purchase = purchases[0];
  const variableFees = [];
  const percentFixed = [];
  for (const item of parsedCosts) {
    const isNotary = /notaire|frais d.?acquisition/i.test(item.label);
    const rateMatch = item.label.match(isNotary ? /(\d+(?:[,.]\d+)?)\s*%/ : /\(\s*(\d+(?:[,.]\d+)?)\s*%[^()]*\)/);
    if (!rateMatch) continue;
    const rate = Number(rateMatch[1].replace(',', '.'));
    if (!isNotary) {
      if (!/commercialisation|honoraire|agence/i.test(item.label)) return incomplete(original, 'Frais indexé sur un pourcentage non pris en charge.');
      percentFixed.push({ item, rate });
      continue;
    }
    const expected = Math.round(purchase.amount * rate / 100);
    if (!Number.isFinite(rate) || Math.abs(expected - item.amount) > 1) return incomplete(original, 'Le pourcentage des frais notariés ne concorde pas avec le prix d’achat.');
    variableFees.push({ item, rate });
  }
  if (variableFees.length !== 1) return incomplete(original, 'La base explicite des frais notariés en % manque ou est ambiguë.');

  const alternative = /prudent|realiste|optimiste|pessimiste|\b(?:bas|haut|haute|basse)\b/;
  // La revente visée par l'utilisateur n'est pas additionnée à l'estimation du rapport
  const estimated = revenueItems.filter(item => !/\bvisee?\b|objectif|saisie?\b/.test(normalize(item.label)));
  let retained = estimated.length ? estimated : revenueItems;
  if (retained.filter(item => alternative.test(normalize(item.label))).length > 1) {
    retained = retained.filter(item => /realiste/.test(normalize(item.label)));
    if (retained.length !== 1) return incomplete(original, 'Plusieurs hypothèses de revente sans hypothèse réaliste unique.');
  }
  const parsedRevenues = [];
  for (const item of retained) {
    const parsed = parseLineMoney(item.value);
    if (!parsed || parsed.amount < 0) return incomplete(original, 'Montant de revenu absent, négatif ou ambigu.');
    parsedRevenues.push({ ...item, amount: parsed.amount });
  }
  let finance = null;
  const interest = statedInterest(lines);
  const financeItem = parsedCosts.find(item => /frais financiers|interets/.test(normalize(item.label)));
  // Seul un montant nettement inférieur est relevé : un montant supérieur peut inclure des frais
  if (interest && financeItem && financeItem.amount < interest.interest * 0.9) {
    finance = { item: financeItem, before: financeItem.amount, after: interest.interest, line: interest.index };
    financeItem.amount = interest.interest;
  }
  const totalRevenue = parsedRevenues.reduce((sum, item) => sum + item.amount, 0);
  const totalCost = parsedCosts.reduce((sum, item) => sum + item.amount, 0);
  if (!(totalCost > 0) || !(totalRevenue > 0)) return incomplete(original, 'Coût total ou revenu total nul.');

  const grossRows = groups.margin.filter(item => /^marge brute\b/i.test(normalize(item.label)));
  const rateRows = groups.margin.filter(item => /^(?:taux de )?rentabilite\b/i.test(normalize(item.label)));
  const otherRows = groups.margin.filter(item => !grossRows.includes(item) && !rateRows.includes(item));
  const knownOther = item => /cout total|total des couts/.test(normalize(item.label)) ||
    (/revente|revenu|chiffre d.affaires/.test(normalize(item.label)) && parseLineMoney(item.value)?.amount === totalRevenue);
  if (grossRows.length !== 1 || rateRows.length !== 1 || !otherRows.every(knownOther)) return incomplete(original, 'Marge brute et taux de rentabilité non identifiables sans ambiguïté.');
  const grossMargin = totalRevenue - totalCost;
  const baseRate = 100 * grossMargin / totalCost;

  const scenarioSection = scenarioSections[0];
  const scenarioTable = findScenarioTable(lines, scenarioSection);
  if (!scenarioTable || !scenarioTable.rows.length) return incomplete(original, 'Tableau de scénarios ou colonnes requises absents ou ambigus.');
  const fixedCosts = parsedCosts
    .filter(item => item !== purchase && !variableFees.some(fee => fee.item === item))
    .reduce((sum, item) => sum + item.amount, 0);
  const edits = new Map();
  const scenarioResults = [];
  const putLine = (index, item, value) => edits.set(index, item.replace(money(value)));
  putLine(costTotals[0].index, costTotals[0], totalCost);
  if (finance) putLine(finance.item.index, finance.item, finance.after);
  if (revenueTotals.length) putLine(revenueTotals[0].index, revenueTotals[0], totalRevenue);
  putLine(grossRows[0].index, grossRows[0], grossMargin);
  edits.set(rateRows[0].index, rateRows[0].replace(percent(baseRate)));
  otherRows.filter(item => /cout/.test(normalize(item.label))).forEach(item => putLine(item.index, item, totalCost));
  // Pourcentage contredisant le montant : le montant est une hypothèse forfaitaire
  const forfaits = percentFixed.filter(({ item, rate }) => Math.abs(totalRevenue * rate / 100 - item.amount) > 1);
  forfaits.forEach(({ item }) => edits.set(item.index, item.relabel(item.label.replace(/\s*\([^()]*%[^()]*\)/, '') + ' (forfait)')));

  for (const scenario of scenarioTable.rows) {
    const cols = scenarioTable.columns;
    if (!stripMarkdown(scenario.row.cells[cols.scenario]) || !parseMoney(scenario.row.cells[cols.purchase], true)) return incomplete(original, 'Scénario sans intitulé ou prix d’achat exploitable.');
    const scenarioPurchase = parseMoney(scenario.row.cells[cols.purchase], true).amount;
    if (scenarioPurchase <= 0) return incomplete(original, 'Prix d’achat de scénario non positif.');
    const scenarioCost = scenarioPurchase + fixedCosts + variableFees.reduce((sum, fee) => sum + scenarioPurchase * fee.rate / 100, 0);
    const scenarioMargin = totalRevenue - scenarioCost;
    const scenarioRate = 100 * scenarioMargin / scenarioCost;
    scenarioResults.push({ label: stripMarkdown(scenario.row.cells[cols.scenario]), purchase: scenarioPurchase, cost: scenarioCost, margin: scenarioMargin, rate: scenarioRate });
    const cells = scenario.row.cells.slice();
    const header = splitPipeRow(lines[scenarioTable.headerIndex]).cells.map(normalize);
    const used = Object.values(cols).filter(c => c !== null);
    for (let column = 0; column < cells.length; column++) {
      if (used.includes(column) || !/[€]|\bEUR\b|euros?\b/i.test(cells[column])) continue;
      if (/notaire|frais d.?acquisition/.test(header[column])) {
        cells[column] = ' ' + wrapLike(cells[column].trim(), money(scenarioPurchase * variableFees[0].rate / 100)) + ' ';
      } else {
        const value = parseLineMoney(cells[column]);
        if (value && finance && Math.abs(value.amount - finance.before) < 1) {
          cells[column] = ' ' + wrapLike(cells[column].trim(), money(finance.after)) + ' ';
          continue;
        }
        if (!value || !parsedCosts.some(item => Math.abs(item.amount - value.amount) < 1)) return incomplete(original, 'Colonne de scénario non recalculable.');
      }
    }
    // Un intitulé qui annonce un taux faux (« marge minimale ~15 % ») perd cette annonce
    const announced = stripMarkdown(cells[cols.scenario]).match(/(\d+(?:[,.]\d+)?)\s*%/);
    if (announced && Math.abs(Number(announced[1].replace(',', '.')) - scenarioRate) > 1) {
      cells[cols.scenario] = ' ' + cells[cols.scenario].trim().replace(/\s*\([^()]*%[^()]*\)/, '').replace(/\s*[—–:-]?\s*(?:marge|rentabilit[ée])?[^|—–()]*?~?\s*\d+(?:[,.]\d+)?\s*%/i, '') + ' ';
    }
    for (const [column, value] of [[cols.total, scenarioCost], [cols.gross, scenarioMargin], [cols.rate, scenarioRate]]) {
      if (column !== null) cells[column] = wrapLike(cells[column], column === cols.rate ? percent(value) : money(value));
    }
    edits.set(scenario.index, scenario.row.render(cells));
  }

  const fee = variableFees[0].rate;
  const estimate = estimateWorks(lines);
  const sumOf = re => parsedCosts.filter(item => re.test(normalize(item.label))).reduce((t, item) => t + item.amount, 0);
  const materialsRetained = sumOf(/materiaux|^travaux$|budget travaux|^travaux (?!main)/);
  const labourPaid = sumOf(/main d.?(?:oe|œ)uvre/);
  const works = {
    materialsEstimate: estimate.materials,
    labourTheoretical: estimate.labour,
    totalWithLabour: estimate.materials != null && estimate.labour != null ? estimate.materials + estimate.labour : null,
    materialsRetained,
    labourPaid,
    retained: materialsRetained + labourPaid,
    reserve: estimate.materials != null && materialsRetained ? materialsRetained - estimate.materials : null
  };
  let economic = null;
  if (!labourPaid && estimate.labour > 0) {
    const cost = totalCost + estimate.labour;
    economic = { labour: estimate.labour, cost, margin: totalRevenue - cost, rate: 100 * (totalRevenue - cost) / cost };
  }
  const targetRevenue = Number(prix_revente_vise) > 0 && Math.abs(Number(prix_revente_vise) - totalRevenue) >= 1 ? Number(prix_revente_vise) : null;
  const target = targetRevenue ? { revenue: targetRevenue, margin: targetRevenue - totalCost, rate: 100 * (targetRevenue - totalCost) / totalCost } : null;
  const thresholds = [
    { label: 'Achat maximum pour 15 % de rentabilité', purchase: maxPurchase(totalRevenue / 1.15, fixedCosts, fee) },
    { label: 'Achat maximum pour 20 % de rentabilité', purchase: maxPurchase(totalRevenue / 1.2, fixedCosts, fee) },
    { label: 'Achat maximum pour 30 000 € de marge', purchase: maxPurchase(totalRevenue - 30000, fixedCosts, fee) }
  ].filter(t => t.purchase > 0);

  const protectedIndexes = new Set();
  for (let i = financial.start; i < financial.end; i++) if (/^\s*(?:\||#|(?:[-*+•]|\d+[.)])\s)/.test(lines[i]) && !/^\s*(?:[-*+•]\s+)?(?:\*\*)?(?:Fourchette|Financement|Honoraires et|Travaux\s*:)/i.test(lines[i])) protectedIndexes.add(i);
  edits.forEach((_, i) => protectedIndexes.add(i));
  protectedIndexes.add(scenarioTable.headerIndex);
  protectedIndexes.add(scenarioTable.separatorIndex);
  scenarioTable.rows.forEach(row => protectedIndexes.add(row.index));

  const source = lines.slice();
  // Phrase approximative sur le prix plafond : remplacée par les seuils calculés
  for (let i = scenarioSection.start; i < scenarioSection.end; i++) {
    if (protectedIndexes.has(i)) continue;
    source[i] = source[i].split(SENTENCES).filter(t => !(/au[- ]del[àa] d/i.test(t) && moneyValues(t).length)).join(' ');
  }
  // Commercialisation / honoraires : on retire les pourcentages contredisant les forfaits
  if (forfaits.length) {
    const amounts = forfaits.map(({ item }) => `${bareLabel(item.label)} ${money(item.amount)}`).join(', ');
    for (let i = 0; i < source.length; i++) {
      if (protectedIndexes.has(i) || source[i].includes('|') || !/commercialisation/i.test(source[i]) || !/\d\s*%/.test(source[i]) || /notaire/i.test(source[i])) continue;
      const prefix = source[i].match(LINE_PREFIX)[0];
      source[i] = `${prefix}Honoraires et commercialisation : hypothèse forfaitaire (${amounts}), montant fixe non calculé en pourcentage, à confirmer.`;
    }
  }

  if (finance) {
    for (let i = 0; i < source.length; i++) {
      if (source[i].includes('|') || edits.has(i) || !/financi|financement/i.test(source[i])) continue;
      source[i] = source[i].replace(amountPattern(finance.before), money(finance.after));
    }
    source[finance.line] += ` Intérêts recalculés sur ces hypothèses (remboursement en fin de prêt) : ${money(finance.after)}.`;
  }

  const narrative = updateNarrative(source, protectedIndexes, { cost: totalCost, margin: grossMargin, rate: baseRate }, scenarioResults);
  const works_ = Object.values(works).filter(v => typeof v === 'number');
  const aligned = alignSentences(narrative.lines, protectedIndexes, {
    cost: totalCost, margin: grossMargin, rate: baseRate, revenue: totalRevenue, purchase: purchase.amount,
    scenarios: scenarioResults, economic,
    amounts: [...parsedCosts.map(i => i.amount), ...works_, Number(prix_demande) || purchase.amount],
    percents: [...variableFees, ...percentFixed].map(v => v.rate),
    references: {
      money: [30000, ...thresholds.map(t => t.purchase), ...scenarioResults.flatMap(r => [r.purchase, r.cost, r.margin]),
        ...(economic ? [economic.margin, economic.cost] : []), ...(target ? [target.revenue, target.margin] : [])],
      rates: [15, 20, ...scenarioResults.map(r => r.rate), ...(economic ? [economic.rate] : []), ...(target ? [target.rate] : [])]
    }
  });

  const output = aligned.lines.map((line, index) => edits.has(index) ? edits.get(index) : line);
  const block = ['### ' + BLOCK_TITLE, '',
    ...thresholds.map(t => `- ${t.label} : ${money(t.purchase)}`), ''];
  const notes = [];
  if (target) notes.push(`- Avec la revente visée saisie (${money(target.revenue)}) au lieu de l’estimation du rapport (${money(totalRevenue)}) : marge brute ${money(target.margin)}, rentabilité ${percent(target.rate)}.`);
  if (economic) notes.push(`- Trésorerie : la main-d’œuvre n’est pas payée (rentabilité ${percent(baseRate)}). Rentabilité économique, avec la main-d’œuvre théorique de ${money(economic.labour)} : marge ${money(economic.margin)}, soit ${percent(economic.rate)} des coûts.`);
  if (works.reserve != null) notes.push(`- Travaux : matériaux estimés ${money(works.materialsEstimate)}, enveloppe retenue ${money(works.materialsRetained)}, ${works.reserve >= 0 ? 'réserve' : 'dépassement'} ${money(Math.abs(works.reserve))}.`);
  notes.push('- Hypothèses maintenues constantes d’un scénario à l’autre : travaux, frais financiers, honoraires et commercialisation. Les frais financiers réels varient avec le montant emprunté : à recalculer avec la banque.');
  block.push(...notes, '');
  let at = scenarioSection.end;
  if (at > 0 && output[at - 1] && output[at - 1].trim()) block.unshift('');
  output.splice(at, 0, ...block);

  return {
    analysis: output.join('\n'),
    complete: true,
    textVerified: narrative.verified && aligned.verified && !output.some(line => line.includes(FLATTERING_NOTE)),
    reason: null,
    purchase: purchase.amount,
    cost: totalCost,
    revenue: totalRevenue,
    margin: grossMargin,
    rate: baseRate,
    scenarios: scenarioResults,
    works,
    economic,
    target,
    thresholds,
    costLabels: parsedCosts.map(item => item.label)
  };
}

module.exports = { recalculateMerchantFinancials };