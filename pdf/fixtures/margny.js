'use strict';

// Rapport d'essai reproduisant la structure du dossier marchand Margny
// (tableaux financiers, scénarios à 6 colonnes, détail par lot à 7 colonnes).
const report = `# 💼 Dossier Marchand de Biens

## Synthèse exécutive
Appartement de 82,88 m², surface retenue : 82,88 m². Acquisition à 110 000 € et revente à 185 000 €.
La marge brute ressort à environ 28 000 €, soit une rentabilité de 16 %.
Sans l'économie de main-d'œuvre, l'opération ne serait pas rentable.
La rénovation vise un DPE amélioré (D→C).

## Analyse du bien
### État actuel
Appartement avec véranda à rénover. DPE : classe E.

### Potentiel
Logement rénovable vers C. Le passage en classe C après rénovation lève tout risque de décote.

## Stratégie proposée
### Travaux à réaliser

| Poste | Matériaux | Main d'œuvre | Total |
|---|---|---|---|
| Cuisine équipée | 4 300 € | 3 200 € | 7 500 € |
| Salle de bain | 3 400 € | 4 000 € | 7 400 € |
| **Électricité** : remise en sécurité des anomalies relevées (tableau, liaisons, prises) | 2 500 € | 3 500 € | 6 000 € |
| Peintures et sols | 4 210 € | 7 000 € | 11 210 € |
| **Évacuations / faux plafond** (reprise de l'évacuation, habillage du **dégagement**) | 2 300 € | 2 500 € | 4 800 € |
| Nettoyage de chantier | 1 000 € | 1 000 € | 2 000 € |

- **Matériaux total : 17 710 €**
- **Main d'œuvre total : 21 200 €**
- **Budget total travaux : 38 910 €**

### Détail par lot

| Lot | Surface | Nature | Opération(s) | Création de valeur | Coût travaux lot | Prix de revente visé/estimé |
|---|---|---|---|---|---|---|
| Lot 1 | 81 m² | Appartement | Rénovation complète avec remise en sécurité électrique et reprise des évacuations | Cuisine ouverte sur le séjour, salle de bain refaite, véranda rafraîchie ; estimation ajustée à la baisse (-5%) faute de stationnement privatif, critère déterminant pour la revente | 20 000 € | 185 000 € |

## Tableau financier prévisionnel

### Coûts

| Poste | Montant |
|---|---|
| Prix d'achat | 110 000 € |
| Frais notaire MB (3 %) | 3 300 € |
| Travaux matériaux | 20 000 € |
| Travaux main d'œuvre | 0 € |
| Frais financiers | 7 500 € |
| Honoraires | 2 000 € |
| Commercialisation (3 %) | 3 500 € |
| **TOTAL** | **146 300 €** |

### Revenus

| Poste | Montant |
|---|---|
| Prix de revente estimé | 185 000 € |

### Marge

| Indicateur | Valeur |
|---|---|
| Marge brute | 38 700 € |
| Rentabilité | 26,5 % |

### Hypothèses retenues
- Fourchette de revente : 175 000 € à 195 000 € (le tableau retient le prix réaliste)
- Honoraires et commercialisation : commercialisation à 2 % du prix de vente

## Prix d'achat à proposer selon la marge visée 💰

| Scénario | Prix d'achat proposé | Frais notaire 3 % | Coût total | Marge brute résultante | Rentabilité |
|---|---|---|---|---|---|
| Offre prudente (marge sécurisée) | 95 000 € | 2 850 € | 130 850 € | 54 150 € | 41,4 % |
| Offre réaliste (recommandée) | 105 000 € | 3 150 € | 141 150 € | 43 850 € | 31,1 % |
| Prix demandé | 110 000 € | 3 300 € | 146 300 € | 38 700 € | 26,5 % |
| Offre plafond (marge minimale ~15 %) | 115 000 € | 3 450 € | 151 450 € | 33 550 € | 22,2 % |

Au-delà de 117 000 €, la marge brute devient insuffisante.

## Recommandation finale
🟡 GO avec négociation
L'opération reste intéressante avec une marge de 38 700 € et une rentabilité de 26,5 %.
`;

const input = {
  analysis: report, location: '60280 Margny-lès-Compiègne', surface: '81',
  prix_demande: '110000', prix_revente_vise: '180000', nb_lots: '1'
};

const documents = {
  dpe: [{ portee: 'logement', classe_energie: 'D', classe_ges: 'D', consommation_kwh_m2_an: 193, emissions_kg_co2_m2_an: 41, date_etablissement: '25/10/2021' }],
  surfaces: [{ m2: 82.88, type: 'Carrez' }, { m2: 82.88, type: 'habitable' }],
  assainissement: [{ date_controle: '25/10/2021', date_certificat: '26/10/2021', valide_jusqu_au: '26/10/2026' }],
  diagnostics: [
    { domaine: 'gaz', constat: 'Anomalie A2 : robinet en attente' },
    { domaine: 'electricite', constat: 'Anomalies mentionnées dans le diagnostic' },
    { domaine: 'amiante', constat: 'Conduits contenant de l’amiante, liste B', localisation: 'parties communes', suite: 'État non dégradé, évaluation périodique' }
  ]
};

module.exports = { report, input, documents };
