'use strict';

// Ajout / retrait d'une section « ## Titre » dans le Markdown d'une analyse.

function bounds(lines, title) {
  const start = lines.findIndex(l => l.trim() === '## ' + title);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
  return { start, end };
}

function removeSection(markdown, title) {
  const lines = String(markdown == null ? '' : markdown).split('\n');
  const found = bounds(lines, title);
  if (found) lines.splice(found.start, found.end - found.start);
  return lines.join('\n');
}

function extractSection(markdown, title) {
  const lines = String(markdown == null ? '' : markdown).split('\n');
  const found = bounds(lines, title);
  return found ? lines.slice(found.start + 1, found.end).join('\n').trim() : null;
}

// position : rang de la section « ## » devant laquelle insérer (à la fin s'il n'y en a pas assez)
function insertSection(markdown, title, body, position) {
  const lines = String(markdown).split('\n');
  const headings = lines.reduce((found, line, i) => (/^##\s/.test(line) ? found.concat(i) : found), []);
  const at = headings.length > position ? headings[position] : lines.length;
  lines.splice(at, 0, '## ' + title, ...body, '');
  return lines.join('\n');
}

module.exports = { insertSection, removeSection, extractSection };
