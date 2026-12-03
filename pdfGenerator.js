// ============================================================
// pdfGenerator.js — Point d'entrée des dossiers PDF
// ============================================================
// Tous les PDF utilisent le moteur commun de railway/pdf/ :
//   pdf/markdown.js  Markdown → blocs structurés (aucune syntaxe brute dans le PDF)
//   pdf/format.js    formatage FR (135 000 €, m², %)
//   pdf/engine.js    mise en page (Inter, charte ardoise/sarcelle, pagination)
//   pdf/core.js      page de garde, chiffres clés, DPE, DVF, avis, bloc final
//   pdf/marchandReport.js  dossier marchand de biens
//   pdf/reports.js         visite, locatif, réparation, annonce, express, avis de valeur
// Les signatures generateXxxPDF(data, res) restent inchangées pour server.js.
const { generateMarchandPDF: renderMarchandPDF } = require('./pdf/marchandReport');
const { recalculateMerchantFinancials } = require('./pdf/financialCheck');
const reports = require('./pdf/reports');

function generateMarchandPDF(data, res) {
  const input = data || {};
  const check = recalculateMerchantFinancials(input.analysis);
  let analysis = check.analysis;
  if (!check.complete) {
    analysis = [analysis, '## Contrôle financier incomplet\nLe tableau financier ou les scénarios n’ont pas pu être contrôlés sans ambiguïté. Les montants d’origine sont conservés ; une vérification manuelle est nécessaire.']
      .filter(Boolean)
      .join('\n\n');
  }
  return renderMarchandPDF({ ...input, analysis }, res);
}

module.exports = {
  generateVisitePDF: reports.generateVisitePDF,
  generateReparationPDF: reports.generateReparationPDF,
  generateAgentPDF: reports.generateAgentPDF,
  generateAgentAcheteurPDF: reports.generateAgentAcheteurPDF,
  generateAgentVendeurPDF: reports.generateAgentVendeurPDF,
  generateMarchandPDF,
  generateExpressPDF: reports.generateExpressPDF,
  generateAvisValeurPDF: reports.generateAvisValeurPDF
};