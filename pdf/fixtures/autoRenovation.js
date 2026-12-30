'use strict';

// Structure et phrases d'un dossier en auto-rénovation : colonne « Total coûts »,
// calendrier en tableau, rappels DPE déjà prudents.
const report = `## Synthèse exécutive
Sur la base d'un prix de revente réaliste de 182 000 €, la marge brute s'établit à 35 700 € (soit environ 24,4 % du coût de revient).

## Analyse du bien
### Potentiel
**Travaux réalisés par l'opérateur :** Économie de main d'œuvre estimée à ~21 000 € — levier principal. Sans cette économie, le prix demandé de 110 000 € ne permettrait pas une marge suffisante.

## Stratégie proposée
**Rappel DPE :** La classe actuelle est D (193 kWh/m²/an). La classe après travaux est un objectif non vérifié.

| Poste | Matériaux | Main d'œuvre | Total |
|---|---|---|---|
| Isolation des murs | 5 980 € | 6 350 € | 12 330 € |
| Rénovation intérieure | 11 730 € | 14 850 € | 26 580 € |

## Tableau financier prévisionnel
### Coûts
| Poste | Montant |
|---|---|
| Prix d'achat | 110 000 € |
| Frais de notaire MB (3 % — art. 1115 CGI) | 3 300 € |
| Travaux matériaux | 20 000 € |
| Travaux main d'œuvre | 0 € |
| Frais financiers | 7 500 € |
| Honoraires | 2 000 € |
| Commercialisation | 3 500 € |
| **TOTAL COÛTS** | **146 300 €** |
### Revenus
| Poste | Montant |
|---|---|
| Prix de revente estimé | 182 000 € |
### Marge
| Indicateur | Valeur |
|---|---|
| Marge brute | 35 700 € |
| Rentabilité (marge brute / total coûts) | 24,4 % |

**Rentabilité de trésorerie vs. rentabilité économique :** La marge économique est d'environ 14 500 € — soit 8,7 %. L'opération est rentable en trésorerie ; elle ne serait pas viable si l'opérateur devait rémunérer de la main d'œuvre externe.

### Hypothèses retenues
- Copropriété : absence de DPE collectif. Des charges ou travaux votés pourraient dégrader la rentabilité — risque non chiffré.

## Prix d'achat à proposer selon la marge visée
| Scénario | Prix d'achat proposé | Frais notaire 3 % | Total coûts | Marge brute résultante | Rentabilité |
|---|---|---|---|---|---|
| Offre prudente (marge sécurisée ≥35 %) | 95 000 € | 2 850 € | 130 850 € | 51 150 € | 39,1 % |
| Offre réaliste (recommandée) | 100 000 € | 3 000 € | 136 000 € | 46 000 € | 33,8 % |
| Prix demandé actuel | 110 000 € | 3 300 € | 146 300 € | 35 700 € | 24,4 % |

Au-delà de 115 000 €, la marge brute descend sous 30 000 €. L'offre recommandée est de 100 000 €.

## Calendrier
| Phase | Timing |
|---|---|
| DPE post-travaux pour valoriser la classe C | Mois 7-8 |

## Recommandation finale
### 🟡 GO AVEC NÉGOCIATION
L'offre recommandée de 100 000 € porte la marge brute à 46 000 € (33,8 %).
`;

const input = { analysis: report, surface: '81', prix_demande: '110000', prix_revente_vise: '180000', nb_lots: '1' };

module.exports = { report, input };
