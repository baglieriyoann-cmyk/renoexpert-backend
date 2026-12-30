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
      total: findColumn(/cout total|investissement total/),
      gross: findColumn(/marge brute(?: resultante)?/),
      rate: findColumn(/rentabilite|taux de rentabilite/)
    };
    const required = [cols.scenario, cols.purchase, cols.gross, cols.rate];
    const validTotal = cols.total === null || (Number.isInteger(cols.total) && cols.total >= 0 && !required.includes(cols.total));
    if (required.every(index => Number.isInteger(index) && index >= 0) &&
        new Set(required).size === required.length && validTotal &&
        header.cells.length === 4 + (cols.total === null ? 0 : 1)) {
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
    const hasFinancialFigure = MONEY_TOKEN.test(line) || PERCENT_TOKEN.test(line);
    const mentionsMetric = /\bmarge\b|rentabilit[ée]|co[uû]t\s+total/i.test(line);
    const declaredTarget = /marge\s+(?:vis[ée]e|minimale acceptable|cible|souhait[ée]e)|rentabilit[ée]\s+(?:vis[ée]e|cible)/i.test(line);
    const recognizedOutput = [baseCostLabel, baseGrossLabel, baseRateLabel, scenarioCostLabel, scenarioGrossLabel, scenarioRateLabel].some(pattern => pattern.test(line));
    if (mentionsMetric && hasFinancialFigure && !declaredTarget && !recognizedOutput) verified = false;
    output[i] = line;
  }
  return { lines: output, verified };
}

function incomplete(original, reason) {
  return { analysis: original, complete: false, reason };
}

function recalculateMerchantFinancials(markdown) {
  const original = String(markdown == null ? '' : markdown);
  if (!original.trim()) return incomplete(original, 'Analyse Markdown absente.');
  const lines = original.split('\n');
  const allSections = sections(lines);
  const financeSections = allSections.filter(s => /tableau financier|bilan financier|plan de financement/i.test(normalize(s.title)));
  let scenarioSections = allSections.filter(s => /scenario|prix d.?achat.*(?:marge|negociation)/i.test(normalize(s.title)));
  if (scenarioSections.length > 1) scenarioSections = scenarioSections.filter(s => /prix d.?achat/.test(normalize(s.title)));
  if (financeSections.length !== 1 || scenarioSections.length !== 1) {
    return incomplete(original, 'Section financière ou section de scénarios absente ou ambiguë.');
  }

  const groups = { costs: [], revenues: [], margin: [] };
  let current = null;
  const financial = financeSections[0];
  for (let i = financial.start; i < financial.end; i++) {
    const h = heading(lines[i]);
    if (h && h.level > 2) {
      current = category(h.title);
      continue;
    }
    if (!current) continue;
    if (lines[i].trim().includes('|')) return incomplete(original, 'Tableau imbriqué non reconnu dans la section financière.');
    if (!/^\s*(?:[-*+•]|\d+[.)])\s+/.test(lines[i])) continue;
    const item = parseKvLine(lines[i]);
    if (!item) return incomplete(original, 'Ligne financière sans paire libellé/montant lisible.');
    if (/ajustement|justification/i.test(item.label)) {
      if (/[€]|\bEUR\b|euros?\b/i.test(item.value)) return incomplete(original, 'Une ligne d’ajustement monétaire exclue du tableau ne peut pas être recalculée sûrement.');
      continue;
    }
    groups[current].push({ ...item, index: i });
  }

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
  const purchases = parsedCosts.filter(item => /^prix d.?achat$|^prix achat$/i.test(normalize(item.label)));
  if (purchases.length !== 1 || purchases[0].amount <= 0) return incomplete(original, 'Prix d’achat de référence absent ou ambigu.');
  const purchase = purchases[0];
  const variableFees = [];
  for (const item of parsedCosts) {
    const isNotary = /notaire/i.test(item.label);
    const rateMatch = item.label.match(isNotary ? /(\d+(?:[,.]\d+)?)\s*%/ : /\((\d+(?:[,.]\d+)?)\s*%\)/);
    if (!rateMatch) continue;
    if (!isNotary) return incomplete(original, 'Frais indexé sur un pourcentage non pris en charge.');
    const rate = Number(rateMatch[1].replace(',', '.'));
    const expected = Math.round(purchase.amount * rate / 100);
    if (!Number.isFinite(rate) || Math.abs(expected - item.amount) > 1) return incomplete(original, 'Le pourcentage des frais notariés ne concorde pas avec le prix d’achat.');
    variableFees.push({ item, rate });
  }
  if (variableFees.length !== 1) return incomplete(original, 'La base explicite des frais notariés en % manque ou est ambiguë.');

  const alternative = /prudent|realiste|optimiste|pessimiste|\b(?:bas|haut|haute|basse)\b/;
  let retained = revenueItems;
  if (revenueItems.filter(item => alternative.test(normalize(item.label))).length > 1) {
    retained = revenueItems.filter(item => /realiste/.test(normalize(item.label)));
    if (retained.length !== 1) return incomplete(original, 'Plusieurs hypothèses de revente sans hypothèse réaliste unique.');
  }
  const parsedRevenues = [];
  for (const item of retained) {
    const parsed = parseLineMoney(item.value);
    if (!parsed || parsed.amount < 0) return incomplete(original, 'Montant de revenu absent, négatif ou ambigu.');
    parsedRevenues.push({ ...item, amount: parsed.amount });
  }
  const totalRevenue = parsedRevenues.reduce((sum, item) => sum + item.amount, 0);
  const totalCost = parsedCosts.reduce((sum, item) => sum + item.amount, 0);
  if (!(totalCost > 0) || !(totalRevenue > 0)) return incomplete(original, 'Coût total ou revenu total nul.');

  const grossRows = groups.margin.filter(item => /^marge brute\b/i.test(normalize(item.label)));
  const rateRows = groups.margin.filter(item => /^(?:taux de )?rentabilite\b/i.test(normalize(item.label)));
  if (grossRows.length !== 1 || rateRows.length !== 1 || groups.margin.length !== 2) return incomplete(original, 'Marge brute et taux de rentabilité non identifiables sans ambiguïté.');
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
  const putLine = (index, item, value) => edits.set(index, replaceKvValue(item, money(value)));
  putLine(costTotals[0].index, costTotals[0], totalCost);
  if (revenueTotals.length) putLine(revenueTotals[0].index, revenueTotals[0], totalRevenue);
  putLine(grossRows[0].index, grossRows[0], grossMargin);
  edits.set(rateRows[0].index, replaceKvValue(rateRows[0], percent(baseRate)));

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
    for (const [column, value] of [[cols.total, scenarioCost], [cols.gross, scenarioMargin], [cols.rate, scenarioRate]]) {
      if (column !== null) cells[column] = wrapLike(cells[column], column === cols.rate ? percent(value) : money(value));
    }
    edits.set(scenario.index, scenario.row.render(cells));
  }

  const protectedIndexes = new Set();
  for (let i = financial.start; i < financial.end; i++) protectedIndexes.add(i);
  protectedIndexes.add(scenarioTable.headerIndex);
  protectedIndexes.add(scenarioTable.separatorIndex);
  scenarioTable.rows.forEach(row => protectedIndexes.add(row.index));
  const narrative = updateNarrative(lines, protectedIndexes, { cost: totalCost, margin: grossMargin, rate: baseRate }, scenarioResults);
  const updated = narrative.lines.map((line, index) => edits.has(index) ? edits.get(index) : line).join('\n');
  return {
    analysis: updated,
    complete: true,
    textVerified: narrative.verified,
    reason: null,
    purchase: purchase.amount,
    revenue: totalRevenue,
    margin: grossMargin,
    rate: baseRate,
    scenarios: scenarioResults
  };
}

module.exports = { recalculateMerchantFinancials };