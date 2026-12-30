// ============================================================
// RénoExpert Backend v3.3 - Comptes utilisateurs + Notifications
// ============================================================
// 
// Nouvelles fonctionnalités :
// - Inscription / Connexion email + mot de passe
// - Quota 5 ANALYSES gratuites (sauf compte admin = illimité)
// - Sauvegardes de projets ILLIMITÉES (pas de coût Anthropic)
// - Notifications email via Brevo
// ============================================================

// Forcer le fuseau horaire France (gère automatiquement été/hiver).
// Évite le décalage UTC dans les dates affichées (emails, dashboard admin).
process.env.TZ = process.env.TZ || 'Europe/Paris';

const express = require('express');
const cors = require('cors');
const multer = require('multer');
const Anthropic = require('@anthropic-ai/sdk');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const pdfGen = require('./pdfGenerator');
const sharp = require('sharp');
const { guardMerchantReport } = require('./pdf/reportGuard');
const documentCheck = require('./pdf/documentCheck');
const { createAdminAuth } = require('./adminAuth');

const app = express();
const PORT = process.env.PORT || 3000;

// Railway place un proxy devant l'app : faire confiance au 1er proxy
// pour récupérer la vraie IP du client (utile pour le rate-limiting).
app.set('trust proxy', 1);

// CORS restreint aux domaines autorisés (front Netlify + domaine custom)
const ALLOWED_ORIGINS = [
  'https://renoexpert.fr',
  'https://www.renoexpert.fr',
  process.env.FRONTEND_URL
].filter(Boolean);
app.use(cors({
  origin: function(origin, callback) {
    // Autorise les requêtes sans origin (apps mobiles, curl, Netlify proxy)
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin) || origin.endsWith('.netlify.app') || origin.endsWith('.railway.app')) {
      return callback(null, true);
    }
    return callback(new Error('Origine non autorisée: ' + origin));
  },
  credentials: true
}));
app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: true, limit: '15mb' }));

// Log minimal des routes d'analyse IA (potentiellement longues) : début, fin, durée.
// Objectif : garder une trace même si la requête reste bloquée ou si le process crash,
// pour diagnostiquer les cas de blocage silencieux (aucune erreur catch côté route).
app.use((req, res, next) => {
  if (!/^\/api\/(analyze|refine)\//.test(req.path)) return next();
  const t0 = Date.now();
  console.log(`[analyse] → ${req.method} ${req.path} start ip=${getClientIp(req)}`);
  res.on('finish', () => {
    console.log(`[analyse] ← ${req.method} ${req.path} status=${res.statusCode} durée=${Date.now() - t0}ms`);
  });
  next();
});

// ============================================================
// RATE-LIMITING (maison, sans dépendance externe)
// ============================================================
// Protège contre les abus : brute-force sur les mots de passe,
// spam de requêtes, bots, et explosion de la facture API.
// Stockage en mémoire (suffisant pour un seul serveur Railway).
// Identifie par IP. Se nettoie automatiquement.
const rateLimitStore = new Map();

// Nettoyage périodique des entrées expirées (toutes les 10 min)
setInterval(() => {
  const now = Date.now();
  for (const [key, data] of rateLimitStore.entries()) {
    if (now > data.resetAt) rateLimitStore.delete(key);
  }
}, 10 * 60 * 1000);

// Récupère l'IP réelle du client (Railway met un proxy devant)
function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return fwd.split(',')[0].trim();
  return req.ip || req.connection?.remoteAddress || 'unknown';
}

// Crée un middleware de rate-limit configurable
// - windowMs : fenêtre de temps en millisecondes
// - max : nombre maximum de requêtes autorisées dans la fenêtre
// - name : identifiant du limiteur (pour séparer les compteurs par type de route)
// - message : message d'erreur personnalisé
function createRateLimiter({ windowMs, max, name, message }) {
  return (req, res, next) => {
    const ip = getClientIp(req);
    const key = `${name}:${ip}`;
    const now = Date.now();

    let data = rateLimitStore.get(key);
    if (!data || now > data.resetAt) {
      // Nouvelle fenêtre
      data = { count: 1, resetAt: now + windowMs };
      rateLimitStore.set(key, data);
      return next();
    }

    data.count++;
    if (data.count > max) {
      const retryAfterSec = Math.ceil((data.resetAt - now) / 1000);
      res.set('Retry-After', String(retryAfterSec));
      const retryMin = Math.ceil(retryAfterSec / 60);
      return res.status(429).json({
        error: message || `Trop de requêtes. Réessayez dans ${retryMin} minute(s).`,
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfter: retryAfterSec
      });
    }
    next();
  };
}

// Limiteur AUTH : anti brute-force (login, register, forgot-password)
// 10 tentatives / 15 min par IP
const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  name: 'auth',
  message: 'Trop de tentatives de connexion. Pour votre sécurité, réessayez dans 15 minutes.'
});

// Limiteur IA : anti-abus coûteux (analyze, refine)
// 20 requêtes / heure par IP (en plus du quota de 5 par compte)
const aiLimiter = createRateLimiter({
  windowMs: 60 * 60 * 1000,
  max: 20,
  name: 'ai',
  message: 'Trop d\'analyses lancées en peu de temps. Réessayez dans une heure.'
});

// Limiteur GÉNÉRAL : anti-spam sur les autres routes API
// 120 requêtes / 15 min par IP
const generalLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 120,
  name: 'general',
  message: 'Trop de requêtes. Patientez quelques minutes.'
});


const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 52 }
});

// Instance dédiée à la route Marchand de Biens : jusqu'à 20 lots, chacun avec ses propres
// photos/documents/devis (photos:50 + documents:60 + devis:60 potentiellement dans une même requête).
const uploadMarchand = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 170 }
});

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

// ============================================================
// VARIABLES D'ENVIRONNEMENT (à définir sur Railway)
// ============================================================
// - ANTHROPIC_API_KEY : ta clé Claude (déjà configurée)
// - DATABASE_URL : ${{Postgres.DATABASE_URL}} (déjà configurée)
// - ADMIN_TOKEN : ton mot de passe pour le dashboard admin
// - ADMIN_EMAIL : TON email (ex: yoann@example.com) = compte illimité
// - BREVO_API_KEY : ta clé API Brevo pour envoyer des emails
// - NOTIFICATION_EMAIL : email où tu veux recevoir les notifications

const ADMIN_TOKEN = process.env.ADMIN_TOKEN
  || require('crypto').randomBytes(32).toString('hex');
if (!process.env.ADMIN_TOKEN) {
  console.warn('⚠️  ADMIN_TOKEN non défini — token aléatoire généré (perdu au redémarrage). Définissez ADMIN_TOKEN dans Railway !');
}
// Pages et routes d'administration : jamais de jeton dans l'adresse (voir adminAuth.js)
const adminAuth = createAdminAuth(ADMIN_TOKEN);
const adminLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10, name: 'admin', message: 'Trop de tentatives. Réessayez dans 15 minutes.' });
app.post('/admin/login', adminLimiter, adminAuth.login);
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase().trim();
const BREVO_API_KEY = process.env.BREVO_API_KEY || '';
const NOTIFICATION_EMAIL = process.env.NOTIFICATION_EMAIL || ADMIN_EMAIL;
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://renoexpert.fr').replace(/\/$/, '');
// ============================================================
// SYSTÈME DE CRÉDITS (remplace le quota par mode)
// ============================================================
// Coût en crédits par type d'analyse
const CREDIT_COSTS = {
  express:         1,   // Chiffrage Express (prompt court)
  reparation:      2,   // Travaux & Réparations (rapport complet sans investissement)
  complet:         3,   // Rapport Complet agent/visite/marchand
  annonce:         1,   // Génération d'annonce immobilière
  analyse_annonce: 3,   // Analyse d'annonce immobilière (acheteur)
  default:         1    // fallback
};
// Crédits offerts à l'inscription (bêta)
const CREDITS_BETA = 10;
// Limite d'analyses affichée dans le dashboard admin (historique, avant système crédits)
const LIMITE_ANALYSES_GRATUIT = 10;
// Admin : crédits illimités (plan 'illimite')

// ============================================================
// CONNEXION POSTGRESQL
// ============================================================

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function initDB() {
  try {
    // Table utilisateurs
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        nom VARCHAR(255),
        plan VARCHAR(20) DEFAULT 'gratuit',
        session_token VARCHAR(255),
        session_expires TIMESTAMP,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        last_login TIMESTAMP
      )
    `);

    // Colonnes SIRET (vérification pro pour modes agent / marchand)
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS siret VARCHAR(14)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS siret_raison_sociale VARCHAR(255)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS siret_verifie_at TIMESTAMP`);

    // Colonnes branding agence (écran Mon agence)
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS agence_nom VARCHAR(255)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS agence_telephone VARCHAR(50)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS agence_adresse VARCHAR(500)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS agence_carte_t VARCHAR(50)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS agence_agent_nom VARCHAR(255)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS agence_logo TEXT`);
    // Marque blanche PDF (dossier marchand & co) : coordonnées complémentaires
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS agence_email VARCHAR(255)`);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS agence_site VARCHAR(255)`);

    // Table feedbacks (mise à jour avec user_id INT pour lier aux comptes)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS feedbacks (
        id SERIAL PRIMARY KEY,
        mode VARCHAR(50),
        note VARCHAR(10),
        probleme TEXT,
        location VARCHAR(255),
        user_id VARCHAR(100),
        user_email VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Vérifier si la colonne user_email existe, sinon l'ajouter
    await pool.query(`
      DO $$ 
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns 
          WHERE table_name='feedbacks' AND column_name='user_email'
        ) THEN
          ALTER TABLE feedbacks ADD COLUMN user_email VARCHAR(255);
        END IF;
      END $$;
    `);
    
    // Table projets (mise à jour : user_id devient l'email)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS projets (
        id SERIAL PRIMARY KEY,
        user_id VARCHAR(100) NOT NULL,
        user_email VARCHAR(255),
        mode VARCHAR(50) NOT NULL,
        titre VARCHAR(255),
        analysis TEXT,
        data JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    
    // Ajouter colonne user_email à projets si pas déjà
    await pool.query(`
      DO $$ 
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns 
          WHERE table_name='projets' AND column_name='user_email'
        ) THEN
          ALTER TABLE projets ADD COLUMN user_email VARCHAR(255);
        END IF;
      END $$;
    `);
    
    await pool.query(`ALTER TABLE projets ADD COLUMN IF NOT EXISTS bien_id INTEGER`);
    await pool.query(`ALTER TABLE projets ADD COLUMN IF NOT EXISTS parent_id INTEGER REFERENCES projets(id)`);
    await pool.query(`ALTER TABLE projets ADD COLUMN IF NOT EXISTS instructions TEXT`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_projets_user ON projets(user_id, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_users_session ON users(session_token)`);

    // Ajouter colonne nb_analyses à users si pas déjà (compteur d'analyses IA lancées)
    await pool.query(`
      DO $$ 
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM information_schema.columns 
          WHERE table_name='users' AND column_name='nb_analyses'
        ) THEN
          ALTER TABLE users ADD COLUMN nb_analyses INTEGER DEFAULT 0;
        END IF;
      END $$;
    `);

    // Table password_resets : stocke les tokens de réinitialisation de mot de passe
    await pool.query(`
      CREATE TABLE IF NOT EXISTS password_resets (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        token VARCHAR(255) UNIQUE NOT NULL,
        expires_at TIMESTAMP NOT NULL,
        used BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_password_resets_token ON password_resets(token)`);

    // Table de suivi des analyses PAR MODE (quota par mode en version test)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS analyses_par_mode (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL,
        mode VARCHAR(50) NOT NULL,
        nb_analyses INTEGER DEFAULT 0,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, mode)
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_apm_user ON analyses_par_mode(user_id, mode)`);

    // Table prospects : emails laissés pour être avertis de la sortie de l'app
    await pool.query(`
      CREATE TABLE IF NOT EXISTS prospects (
        id SERIAL PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        mode VARCHAR(50),
        user_id INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_prospects_email ON prospects(email)`);

    // Table questionnaires : réponses au questionnaire de fin d'analyse
    await pool.query(`
      CREATE TABLE IF NOT EXISTS questionnaires (
        id SERIAL PRIMARY KEY,
        user_id INTEGER,
        user_email VARCHAR(255),
        mode VARCHAR(50),
        utilite VARCHAR(50),
        precision_estim VARCHAR(50),
        pret_a_payer VARCHAR(50),
        prix_juste VARCHAR(100),
        amelioration TEXT,
        recommander VARCHAR(20),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_questionnaires_user ON questionnaires(user_id)`);

    // === NOUVEAU SYSTÈME CRÉDITS + PROFILS (mai 2026) ===
    // Colonne credits (solde disponible, défaut 3 crédits bêta)
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='credits') THEN
          ALTER TABLE users ADD COLUMN credits INTEGER DEFAULT ${CREDITS_BETA};
        END IF;
      END $$;
    `);
    // Colonne profil (array ex: '{"agent"}', '{"particulier"}', '{"investisseur"}')
    await pool.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='profil') THEN
          ALTER TABLE users ADD COLUMN profil TEXT[] DEFAULT '{}';
        END IF;
      END $$;
    `);

    // Table biens (portefeuille agent / investisseur)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS biens (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        adresse VARCHAR(500),
        type_bien VARCHAR(100),
        surface NUMERIC(8,2),
        nb_niveaux INTEGER DEFAULT 1,
        date_visite DATE,
        statut VARCHAR(50) DEFAULT 'actif',
        fourchette_basse INTEGER,
        fourchette_haute INTEGER,
        rapport_complet TEXT,
        notes TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_biens_user ON biens(user_id, created_at DESC)`);

    // Table pieces (arbre généalogique : bien → étage → pièce)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS pieces (
        id SERIAL PRIMARY KEY,
        bien_id INTEGER NOT NULL REFERENCES biens(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL,
        etage VARCHAR(50),
        nom VARCHAR(100),
        surface NUMERIC(6,2),
        statut VARCHAR(20) DEFAULT 'standard',
        travaux TEXT[],
        fourchette_basse INTEGER,
        fourchette_haute INTEGER,
        analyse_express TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_pieces_bien ON pieces(bien_id)`);

    // Table satisfaction (mini questionnaire post-analyse)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS satisfaction (
        id SERIAL PRIMARY KEY,
        user_id INTEGER,
        user_email VARCHAR(255),
        mode VARCHAR(50),
        note INTEGER,
        precis BOOLEAN,
        commentaire TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Table LISTE D'ATTENTE — prospects intéressés par la future version payante.
    // Permet de mesurer la demande réelle et de fixer le prix juste avant d'ouvrir les paiements.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS liste_attente (
        id SERIAL PRIMARY KEY,
        user_id INTEGER,
        email VARCHAR(255) NOT NULL,
        mode VARCHAR(50),
        prix_souhaite VARCHAR(100),
        frequence VARCHAR(100),
        commentaire TEXT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_liste_attente_email ON liste_attente(email)`);

    // Migration : colonne dpe_classe sur la table biens
    await pool.query(`ALTER TABLE biens ADD COLUMN IF NOT EXISTS dpe_classe VARCHAR(1)`);

    // Colonnes manquantes table biens (juin 2026)
    await pool.query(`ALTER TABLE biens ADD COLUMN IF NOT EXISTS nb_pieces INTEGER`);
    await pool.query(`ALTER TABLE biens ADD COLUMN IF NOT EXISTS nb_chambres INTEGER`);
    await pool.query(`ALTER TABLE biens ADD COLUMN IF NOT EXISTS annee_construction INTEGER`);
    await pool.query(`ALTER TABLE biens ADD COLUMN IF NOT EXISTS surface_terrain NUMERIC(10,2)`);
    await pool.query(`ALTER TABLE biens ADD COLUMN IF NOT EXISTS etat_bien VARCHAR(50)`);
    await pool.query(`ALTER TABLE biens ADD COLUMN IF NOT EXISTS ville VARCHAR(150)`);
    await pool.query(`ALTER TABLE biens ADD COLUMN IF NOT EXISTS code_postal VARCHAR(10)`);
    // Liaison avis_de_valeur → bien (historique par bien)
    await pool.query(`ALTER TABLE avis_de_valeur ADD COLUMN IF NOT EXISTS bien_id INTEGER`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_avis_bien ON avis_de_valeur(bien_id)`);

    // Table cache mutations DVF/DV3F par commune (schéma enrichi compatible futur import DV3F)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dvf_mutations (
        id SERIAL PRIMARY KEY,
        code_insee VARCHAR(10) NOT NULL,
        date_mutation DATE,
        nature_mutation VARCHAR(50),
        valeur_fonciere NUMERIC(12,2),
        surface_reelle_bati NUMERIC(8,2),
        type_local VARCHAR(50),
        nb_pieces INTEGER,
        latitude NUMERIC(10,7),
        longitude NUMERIC(10,7),
        source VARCHAR(20) DEFAULT 'dvf',
        qualite_indicateur SMALLINT DEFAULT 0,
        annee_import INTEGER,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dvf_insee ON dvf_mutations(code_insee)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_dvf_date ON dvf_mutations(code_insee, date_mutation DESC)`);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_dvf_dedup ON dvf_mutations(code_insee, valeur_fonciere, surface_reelle_bati, date_mutation, type_local) WHERE date_mutation IS NOT NULL`);

    // Caps de prix par zone (plancher/plafond pour neutraliser anomalies rurales)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS prix_caps_commune (
        id SERIAL PRIMARY KEY,
        code_insee VARCHAR(10) NOT NULL,
        type_bien VARCHAR(20) NOT NULL,
        plancher INTEGER,
        plafond INTEGER,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(code_insee, type_bien)
      )
    `);

    // Coefficients d'ajustement prix selon classe DPE (paramétrables en base)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dpe_coefficients (
        classe CHAR(1) PRIMARY KEY,
        ajustement_pct NUMERIC(5,2) NOT NULL,
        description TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Valeurs par défaut (insérées seulement si la table est vide)
    await pool.query(`
      INSERT INTO dpe_coefficients(classe, ajustement_pct, description) VALUES
        ('A',  6.0, 'Performance excellente — surcote premium'),
        ('B',  3.0, 'Très bonne performance'),
        ('C',  0.0, 'Neutre — norme actuelle'),
        ('D',  0.0, 'Neutre'),
        ('E', -5.0, 'Logement énergivore — légère décote'),
        ('F',-12.0, 'Passoire énergétique — interdiction location 2028'),
        ('G',-20.0, 'Passoire urgente — interdit location dès maintenant')
      ON CONFLICT (classe) DO NOTHING
    `);

    // Historique des avis de valeur générés par les agents
    await pool.query(`
      CREATE TABLE IF NOT EXISTS avis_de_valeur (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        location TEXT,
        surface NUMERIC(10,2),
        prix_m2_agent NUMERIC(10,2),
        analysis TEXT NOT NULL,
        dvf_snapshot JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Suivi d'activité bêta-testeurs (preuve d'engagement pour Google Play Console)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_sessions (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        user_agent TEXT
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id, created_at DESC)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_activity_logs (
        id SERIAL PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        action_name VARCHAR(100) NOT NULL,
        details JSONB,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_user_activity_user ON user_activity_logs(user_id, created_at DESC)`);

    // Refonte suivi d'activité (août 2026) : sessions à durée mesurée + événements granulaires par mode
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        id SERIAL PRIMARY KEY,
        session_uuid UUID NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        started_at TIMESTAMP DEFAULT NOW(),
        last_seen_at TIMESTAMP DEFAULT NOW(),
        ended_at TIMESTAMP,
        duration_seconds INTEGER,
        user_agent TEXT
      )
    `);
    await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_uuid ON sessions(session_uuid)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, started_at DESC)`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS events (
        id SERIAL PRIMARY KEY,
        session_id INTEGER REFERENCES sessions(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        event_name VARCHAR(50) NOT NULL,
        mode VARCHAR(30),
        metadata JSONB,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_events_user ON events(user_id, created_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_events_name_mode ON events(event_name, mode, created_at DESC)`);

    // Migration juin 2026 : correction — remet tous les utilisateurs en 'gratuit' + 10 crédits (sauf admin)
    if (ADMIN_EMAIL) {
      await pool.query(`UPDATE users SET plan = 'gratuit', credits = 10 WHERE email != $1`, [ADMIN_EMAIL]);
    } else {
      await pool.query(`UPDATE users SET plan = 'gratuit', credits = 10`);
    }

    console.log('✅ Base de données initialisée');
  } catch (err) {
    console.error('❌ Erreur init DB:', err.message);
  }
}

initDB();

// Filet de sécurité : ferme les sessions restées ouvertes sans heartbeat (onglet oublié, crash navigateur)
setInterval(async () => {
  try {
    await pool.query(`
      UPDATE sessions
      SET ended_at = last_seen_at,
          duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (last_seen_at - started_at))::INTEGER)
      WHERE ended_at IS NULL
        AND last_seen_at < NOW() - INTERVAL '5 minutes'
    `);
  } catch (err) {
    console.error('Erreur fermeture sessions orphelines:', err.message);
  }
}, 10 * 60 * 1000);

// ============================================================
// HELPER : ENVOYER UN EMAIL VIA BREVO
// ============================================================

async function sendEmail(to, subject, htmlContent) {
  if (!BREVO_API_KEY) {
    console.log('⚠️ BREVO_API_KEY non configurée, email non envoyé');
    return false;
  }
  
  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': BREVO_API_KEY,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        sender: { name: 'RénoExpert', email: process.env.SENDER_EMAIL || 'baglieriyoann@gmail.com' },
        to: [{ email: to }],
        subject,
        htmlContent
      })
    });
    
    if (!response.ok) {
      const errorText = await response.text();
      console.error('❌ Erreur Brevo:', errorText);
      return false;
    }
    
    console.log('✅ Email envoyé à', to);
    return true;
  } catch (err) {
    console.error('❌ Erreur envoi email:', err.message);
    return false;
  }
}

// Template email simple
function emailTemplate(title, content, buttonText, buttonUrl) {
  return `
    <!DOCTYPE html>
    <html>
    <head><meta charset="UTF-8"></head>
    <body style="font-family: Arial, sans-serif; background: #f5f7fb; margin: 0; padding: 20px;">
      <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; margin: 0 auto; background: white; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,102,255,0.1);">
        <tr>
          <td style="background: linear-gradient(135deg, #0066ff, #4d94ff); padding: 30px; text-align: center;">
            <h1 style="color: white; margin: 0; font-size: 24px;">🏠 RénoExpert</h1>
          </td>
        </tr>
        <tr>
          <td style="padding: 30px;">
            <h2 style="color: #0a0e27; margin: 0 0 20px;">${title}</h2>
            <div style="color: #5e6987; line-height: 1.6; font-size: 14px;">
              ${content}
            </div>
            ${buttonText && buttonUrl ? `
              <div style="text-align: center; margin: 30px 0;">
                <a href="${buttonUrl}" style="display: inline-block; background: linear-gradient(135deg, #0066ff, #4d94ff); color: white; padding: 14px 28px; text-decoration: none; border-radius: 10px; font-weight: 700;">${buttonText}</a>
              </div>
            ` : ''}
          </td>
        </tr>
        <tr>
          <td style="background: #f5f7fb; padding: 20px; text-align: center; color: #8b95b0; font-size: 12px;">
            © RénoExpert ${new Date().getFullYear()} · Propulsé par Claude AI
          </td>
        </tr>
      </table>
    </body>
    </html>
  `;
}

// ============================================================
// AUTHENTIFICATION - HELPERS
// ============================================================

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ============================================================
// DONNÉES DE PRIX IMMOBILIER RÉELLES (DVF / DV3F)
// ============================================================
const dvfCache = new Map();
const DVF_CACHE_MS = 24 * 60 * 60 * 1000; // 24h

function median(arr) {
  if (!arr.length) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? Math.round(sorted[mid]) : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function moyenne(arr) {
  return arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : 0;
}

function ecartType(arr, moy) {
  if (arr.length < 2) return 0;
  const m = moy !== undefined ? moy : moyenne(arr);
  return Math.sqrt(arr.reduce((s, x) => s + (x - m) ** 2, 0) / arr.length);
}

// Retire les valeurs au-delà de ±2 écarts-types (spec 1.2)
function filtrerOutliers(arr) {
  if (arr.length < 5) return arr;
  const m = moyenne(arr);
  const sd = ecartType(arr, m);
  if (sd === 0) return arr;
  return arr.filter(x => x >= m - 2 * sd && x <= m + 2 * sd);
}

// Calcule un indice de confiance sur les comparables retenus (spec 1.3)
function calculerConfiance(arr) {
  const n = arr.length;
  if (n === 0) return { niveau: 'faible', n: 0, cv: null };
  const m = moyenne(arr);
  const sd = ecartType(arr, m);
  const cv = m > 0 ? Math.round((sd / m) * 100) : 100; // coefficient de variation en %

  let points = 0;
  if (n >= 20) points += 3; else if (n >= 10) points += 2; else if (n >= 5) points += 1;
  if (cv < 25) points += 2; else if (cv < 40) points += 1;

  const niveau = points >= 4 ? 'eleve' : points >= 2 ? 'moyen' : 'faible';
  return { niveau, n, cv };
}

// Récupère le code INSEE d'une commune à partir du code postal (API officielle géo)
async function getCodeInsee(codePostal, nomCommune) {
  try {
    const url = `https://geo.api.gouv.fr/communes?codePostal=${encodeURIComponent(codePostal)}&fields=nom,code&format=json`;
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const communes = await r.json();
    if (!communes || communes.length === 0) return null;
    if (communes.length > 1 && nomCommune) {
      const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z]/g, '');
      const match = communes.find(c => norm(c.nom) === norm(nomCommune) || norm(c.nom).includes(norm(nomCommune)) || norm(nomCommune).includes(norm(c.nom)));
      if (match) return { code: match.code, nom: match.nom };
    }
    return { code: communes[0].code, nom: communes[0].nom };
  } catch (err) {
    console.error('⚠️ getCodeInsee échec:', err.message);
    return null;
  }
}

// Retourne un tableau de mutations normalisées {valeur, surface, type, date} ou null.
// Source principale : CSV géo-DVF officiel (files.data.gouv.fr). Secours : API cquest.
async function fetchMutationsDVF(codePostal, codeInsee) {
  if (codeInsee) {
    const dept = codeInsee.length >= 5 ? codeInsee.substring(0, 2) : codeInsee;
    const annees = ['2024', '2023'];
    let toutes = [];
    for (const annee of annees) {
      try {
        const url = `https://files.data.gouv.fr/geo-dvf/latest/csv/${annee}/communes/${dept}/${codeInsee}.csv`;
        const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
        if (!r.ok) continue;
        const csv = await r.text();
        const lignes = csv.split('\n');
        if (lignes.length < 2) continue;
        const entetes = lignes[0].split(',');
        const idx = {
          valeur: entetes.indexOf('valeur_fonciere'),
          surface: entetes.indexOf('surface_reelle_bati'),
          type: entetes.indexOf('type_local'),
          nature: entetes.indexOf('nature_mutation'),
          date: entetes.indexOf('date_mutation'),
          pieces: entetes.indexOf('nombre_pieces_principales')
        };
        if (idx.valeur < 0 || idx.surface < 0) continue;
        for (let i = 1; i < lignes.length; i++) {
          const cols = lignes[i].split(',');
          if (cols.length < 4) continue;
          const nature = idx.nature >= 0 ? cols[idx.nature] : 'Vente';
          if (nature && nature !== 'Vente') continue;
          toutes.push({
            valeur: parseFloat(cols[idx.valeur]),
            surface: parseFloat(cols[idx.surface]),
            type: cols[idx.type] || '',
            date: idx.date >= 0 ? cols[idx.date] : null,
            pieces: idx.pieces >= 0 ? parseInt(cols[idx.pieces]) || null : null
          });
        }
      } catch (err) {
        console.error(`⚠️ DVF CSV ${annee} échec:`, err.message);
      }
    }
    if (toutes.length > 0) {
      console.log(`✅ DVF CSV officiel : ${toutes.length} lignes pour INSEE ${codeInsee}`);
      return toutes;
    }
  }

  try {
    const url = `https://api.cquest.org/dvf?code_postal=${codePostal}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(9000) });
    if (r.ok) {
      const json = await r.json();
      const recs = json.features || json.resultats || [];
      const mutations = recs.map(f => {
        const p = f.properties || f;
        return {
          valeur: parseFloat(p.valeur_fonciere),
          surface: parseFloat(p.surface_relle_bati || p.surface_reelle_bati),
          type: p.type_local || '',
          date: p.date_mutation || null,
          pieces: null
        };
      });
      if (mutations.length > 0) {
        console.log(`✅ DVF secours (cquest) : ${mutations.length} mutations pour CP ${codePostal}`);
        return mutations;
      }
    }
  } catch (err) {
    console.error('⚠️ DVF secours (cquest) échec:', err.message);
  }

  console.log(`❌ DVF : aucune source n'a répondu pour CP ${codePostal} / INSEE ${codeInsee}`);
  return null;
}

// Charge les caps de prix depuis la DB pour une commune (plancher/plafond par type)
async function loadPrixCaps(codeInsee) {
  if (!codeInsee) return {};
  try {
    const r = await pool.query(
      'SELECT type_bien, plancher, plafond FROM prix_caps_commune WHERE code_insee = $1',
      [codeInsee]
    );
    const caps = {};
    for (const row of r.rows) caps[row.type_bien] = { plancher: row.plancher, plafond: row.plafond };
    return caps;
  } catch { return {}; }
}

// Pipeline complet : fetch → pré-filtrage → outliers ±2σ → caps zone → médiane + confiance
async function getDVFData(codePostal, nomCommune) {
  if (!codePostal) return null;
  const norm = (s) => s ? s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '') : '';
  const cacheKey = nomCommune ? `${codePostal}:${norm(nomCommune)}` : String(codePostal);
  const cached = dvfCache.get(cacheKey);
  if (cached && Date.now() < cached.expires) return cached.data;

  try {
    const insee = await getCodeInsee(codePostal, nomCommune);
    const [mutations, caps] = await Promise.all([
      fetchMutationsDVF(codePostal, insee ? insee.code : null),
      loadPrixCaps(insee ? insee.code : null)
    ]);
    if (!mutations || mutations.length === 0) return null;

    const now = Date.now();
    const prixParType = { Maison: [], Appartement: [] };

    mutations.forEach(m => {
      if (!m.valeur || !m.surface || m.surface < 9 || m.surface > 2000) return;
      if (m.valeur < 10000 || m.valeur > 5000000) return;
      const prixM2 = m.valeur / m.surface;
      if (prixM2 < 200 || prixM2 > 25000) return;
      const type = m.type === 'Maison' ? 'Maison' : m.type === 'Appartement' ? 'Appartement' : null;
      if (!type) return;
      // Calcul ancienneté (mois)
      let ageMois = null;
      if (m.date) {
        const d = new Date(m.date);
        if (!isNaN(d)) ageMois = Math.round((now - d.getTime()) / (1000 * 60 * 60 * 24 * 30));
      }
      prixParType[type].push({ prix: prixM2, age: ageMois });
    });

    const calculerStats = (items, typeCap) => {
      if (!items.length) return null;
      let prix = items.map(i => i.prix);
      // 1. Filtrage outliers ±2σ
      prix = filtrerOutliers(prix);
      // 2. Application des caps zone si définis
      const cap = caps[typeCap];
      if (cap) {
        if (cap.plancher) prix = prix.filter(p => p >= cap.plancher);
        if (cap.plafond)  prix = prix.filter(p => p <= cap.plafond);
      }
      if (!prix.length) return null;
      const confiance = calculerConfiance(prix);
      return {
        prix_m2_median: median(prix),
        nb_ventes: prix.length,
        nb_ventes_brutes: items.length,
        confiance: confiance.niveau,
        cv: confiance.cv
      };
    };

    let maison = calculerStats(prixParType.Maison, 'Maison');
    let appartement = calculerStats(prixParType.Appartement, 'Appartement');
    if (!maison && !appartement) return null;

    // Sanity check : en zone rurale avec peu de ventes, un appartement atypique peut fausser la médiane
    if (appartement && appartement.nb_ventes < 5) {
      if (!maison || appartement.prix_m2_median > maison.prix_m2_median * 2.5) {
        appartement = null;
      }
    }

    const result = {
      commune: insee ? insee.nom : ('CP ' + codePostal),
      code_insee: insee ? insee.code : null,
      maison: maison || { prix_m2_median: null, nb_ventes: 0, confiance: 'faible', cv: null },
      appartement: appartement || { prix_m2_median: null, nb_ventes: 0, confiance: 'faible', cv: null },
      source: 'DVF (ventes réelles, data.gouv.fr — outliers filtrés ±2σ)'
    };
    dvfCache.set(cacheKey, { data: result, expires: Date.now() + DVF_CACHE_MS });
    return result;
  } catch (err) {
    console.error('⚠️ getDVFData échec:', err.message);
    return null;
  }
}

// Construit le bloc texte injecté dans le prompt IA avec données prix + indice de confiance
function buildDVFContext(dvf, prixAgentM2) {
  let bloc = '\n=== DONNEES DE PRIX REELLES (a utiliser EN PRIORITE pour l\'estimation) ===\n';
  if (prixAgentM2 && parseFloat(prixAgentM2) > 0) {
    bloc += `Prix au m2 de reference SAISI PAR L'AGENT : ${prixAgentM2} €/m2. Utilise-le comme pivot principal.\n`;
  }
  if (dvf) {
    const niveauFr = { eleve: 'ELEVEE', moyen: 'MOYENNE', faible: 'FAIBLE' };
    bloc += `\nVentes reelles filtrees (outliers ±2σ exclus) pour ${dvf.commune} :\n`;
    if (dvf.maison && dvf.maison.prix_m2_median) {
      const c = dvf.maison;
      bloc += `- MAISONS : prix median ${c.prix_m2_median} €/m2 (${c.nb_ventes} ventes retenues sur ${c.nb_ventes_brutes || c.nb_ventes} — confiance ${niveauFr[c.confiance] || c.confiance})\n`;
    }
    if (dvf.appartement && dvf.appartement.prix_m2_median) {
      const c = dvf.appartement;
      bloc += `- APPARTEMENTS : prix median ${c.prix_m2_median} €/m2 (${c.nb_ventes} ventes retenues sur ${c.nb_ventes_brutes || c.nb_ventes} — confiance ${niveauFr[c.confiance] || c.confiance})\n`;
    }
    const maisConf = dvf.maison && dvf.maison.confiance;
    if (maisConf === 'faible') {
      bloc += `ATTENTION : peu de ventes comparables dans ce secteur. La mediane est moins fiable — l'agent doit valider le prix avec sa connaissance locale et les annonces recentes.\n`;
    }
    bloc += `\nNOTE : ces prix sont des MEDIANES toutes ventes confondues (bons etats ET a renover). Pour un bien EN BON ETAT, le prix se situe dans le HAUT de la fourchette. Pour un bien a renover, dans le bas. Ajuste selon l'etat reel constate sur les photos.\n`;
  } else if (!prixAgentM2) {
    bloc += 'Aucune donnee de prix disponible pour cette commune et aucun prix saisi.\n';
    bloc += 'IMPORTANT : sois genereux dans l\'estimation, ne sous-estime jamais. Donne une fourchette large avec note "a valider par l\'agent avec les comparables locaux".\n';
  }
  bloc += '=== FIN DONNEES PRIX ===\n';
  return bloc;
}

// Extrait un code postal (5 chiffres) d'une chaîne de localisation
function extraireCodePostal(location) {
  if (!location) return null;
  const m = String(location).match(/\b(\d{5})\b/);
  return m ? m[1] : null;
}

// Extrait le nom de commune d'une chaîne d'adresse (le texte qui suit le code postal)
// Ex: "123B Rue des Jardins 73240 Saint-Genix-les-Villages" -> "Saint-Genix-les-Villages"
function extraireNomCommune(location) {
  if (!location) return null;
  const m = String(location).match(/\b\d{5}\b\s*[,;]?\s*(.+)$/);
  return m ? (m[1].trim() || null) : null;
}

// Routes d'administration : un jeton placé dans l'adresse est refusé
function refuseUrlToken(req, res, next) {
  if (req.query.token !== undefined) return res.status(401).json({ error: 'Jeton refusé dans l’adresse : utilisez l’en-tête Authorization.' });
  next();
}

// Middleware pour vérifier l'authentification
async function requireAuth(req, res, next) {
  // Jamais de jeton de session dans l'adresse (journaux, historique)
  const token = req.headers.authorization?.replace('Bearer ', '') || req.body?.token;
  
  if (!token) {
    return res.status(401).json({ error: 'Non authentifié', code: 'NO_TOKEN' });
  }
  
  try {
    const result = await pool.query(
      'SELECT id, email, nom, plan, nb_analyses, siret, credits, profil FROM users WHERE session_token = $1 AND session_expires > NOW()',
      [token]
    );
    
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Session expirée', code: 'SESSION_EXPIRED' });
    }
    
    req.user = result.rows[0];
    next();
  } catch (err) {
    console.error('Erreur auth:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
}

// ============================================================
// QUOTA ANALYSES — Helpers
// ============================================================
// Extrait le mode depuis l'URL de la requête (/api/analyze/agent -> 'agent', /api/refine/visite -> 'visite')
function getModeFromReq(req) {
  const m = req.path.match(/\/api\/(?:analyze|refine)\/(\w+)/);
  if (m) return m[1];
  if (req.path.includes('/api/annonce')) return 'agent'; // l'annonce compte dans le quota agent
  return null;
}

// Récupère le nombre d'analyses déjà faites pour un mode donné
async function getNbAnalysesMode(userId, mode) {
  try {
    const r = await pool.query(
      'SELECT nb_analyses FROM analyses_par_mode WHERE user_id = $1 AND mode = $2',
      [userId, mode]
    );
    return r.rows.length ? parseInt(r.rows[0].nb_analyses || 0) : 0;
  } catch (err) {
    console.error('⚠️ getNbAnalysesMode échec:', err.message);
    return 0;
  }
}

// ============================================================
// CRÉDITS — Middleware + helpers
// ============================================================

// Récupère le coût en crédits selon le type d'analyse
function getCreditCost(req) {
  if (req.path.includes('/api/analyze/express')) return CREDIT_COSTS.express;
  if (req.path.includes('/api/refine/express')) return CREDIT_COSTS.express;
  if (req.path.includes('/api/analyze/reparation')) return CREDIT_COSTS.reparation;
  if (req.path.includes('/api/analyze/annonce')) return CREDIT_COSTS.analyse_annonce;
  if (req.path.includes('/api/annonce')) return CREDIT_COSTS.annonce;
  if (req.path.includes('/api/refine/agent')) return 1;
  if (req.path.includes('/api/pdf/agent-acheteur')) return 1;
  if (req.path.includes('/api/pdf/agent-vendeur')) return 1;
  if (req.path.includes('/api/pdf/avis-valeur')) return 2;
  return CREDIT_COSTS.complet; // toutes les autres analyses = rapport complet = 3
}

// Mode 100% gratuit — vérification de crédits désactivée
async function checkCredits(req, res, next) {
  req.creditCost = getCreditCost(req);
  next();
}

// Mode 100% gratuit — déduction de crédits désactivée
async function deductCredits(userId, cost) {
}

// Compat : checkAnalysesQuota redirige vers checkCredits
const checkAnalysesQuota = checkCredits;

// ============================================================
// VÉRIFICATION SIRET (modes pro : agent / marchand)
// ============================================================
// 1) Contrôle de format + clé de Luhn (toujours appliqué, instantané, hors-ligne)
function validerSiretFormat(siret) {
  if (!siret) return false;
  const s = String(siret).replace(/\s/g, '');
  if (!/^\d{14}$/.test(s)) return false;
  // Clé de Luhn sur les 14 chiffres
  let somme = 0;
  for (let i = 0; i < 14; i++) {
    let chiffre = parseInt(s[i], 10);
    // Les positions paires (en partant de la droite, i pair depuis la gauche sur 14 chiffres) sont doublées
    if (i % 2 === 0) {
      chiffre *= 2;
      if (chiffre > 9) chiffre -= 9;
    }
    somme += chiffre;
  }
  return somme % 10 === 0;
}

// 2) Vérification réelle via l'API Sirene de l'INSEE (api.insee.fr/api-sirene/3.11).
//    Authentification par simple clé API dans le header X-INSEE-Api-Key-Integration.
//    S'active uniquement si INSEE_API_KEY est configurée.
//    Renvoie { ok, etablissement_actif, raison_sociale } ou { ok:false, raison }.
async function verifierSiretInsee(siret) {
  const s = String(siret).replace(/\s/g, '');
  // Format d'abord (gratuit, instantané)
  if (!validerSiretFormat(s)) {
    return { ok: false, raison: 'format', message: 'Numéro SIRET invalide (14 chiffres attendus).' };
  }
  // Si la clé INSEE n'est pas configurée, on accepte sur la base du format (mode bêta dégradé)
  const apiKey = process.env.INSEE_API_KEY;
  if (!apiKey) {
    console.warn('⚠️  INSEE_API_KEY non définie — vérification SIRET sur format uniquement (un faux SIRET valide peut passer).');
    return { ok: true, etablissement_actif: null, raison_sociale: null, source: 'format_only' };
  }
  // Appel API Sirene établissement
  try {
    const base = process.env.INSEE_SIRENE_URL || 'https://api.insee.fr/api-sirene/3.11';
    const r = await fetch(`${base}/siret/${s}`, {
      headers: {
        'X-INSEE-Api-Key-Integration': apiKey,
        'Accept': 'application/json'
      }
    });
    if (r.status === 404) {
      return { ok: false, raison: 'introuvable', message: 'Ce SIRET n\'existe pas au répertoire Sirene.' };
    }
    if (r.status === 401 || r.status === 403) {
      // Problème de clé : on ne bloque pas un vrai pro, on retombe sur le format
      console.error('⚠️ INSEE clé refusée HTTP', r.status);
      return { ok: true, etablissement_actif: null, raison_sociale: null, source: 'format_fallback' };
    }
    if (!r.ok) {
      console.error('⚠️ INSEE Sirene HTTP', r.status);
      return { ok: true, etablissement_actif: null, raison_sociale: null, source: 'format_fallback' };
    }
    const data = await r.json();
    const etab = data.etablissement || {};
    const periodes = etab.periodesEtablissement || [];
    // La période en vigueur a dateFin = null ; sinon on prend la première
    const courante = periodes.find(p => p.dateFin === null) || periodes[0] || {};
    const actif = courante.etatAdministratifEtablissement === 'A';
    const ul = etab.uniteLegale || {};
    const raison = ul.denominationUniteLegale
      || [ul.prenom1UniteLegale, ul.nomUniteLegale].filter(Boolean).join(' ').trim()
      || null;
    if (!actif) {
      return { ok: false, raison: 'ferme', message: 'Cet établissement est fermé au répertoire Sirene.' };
    }
    return { ok: true, etablissement_actif: true, raison_sociale: raison, source: 'insee' };
  } catch (e) {
    console.error('⚠️ INSEE Sirene appel échec:', e.message);
    return { ok: true, etablissement_actif: null, raison_sociale: null, source: 'format_fallback' };
  }
}

// Middleware : bloque les modes pro (agent / marchand) si le compte n'a pas de SIRET validé.
// L'admin ('illimite') passe toujours.
async function requireSiret(req, res, next) {
  if (req.user.plan === 'illimite') return next();
  const mode = getModeFromReq(req);
  if (mode !== 'agent' && mode !== 'marchand') return next(); // seuls agent/marchand sont concernés
  if (req.user.siret && validerSiretFormat(req.user.siret)) return next();
  return res.status(403).json({
    error: 'Ce mode est réservé aux professionnels. Renseignez votre numéro SIRET pour y accéder.',
    code: 'SIRET_REQUIS',
    mode: mode
  });
}

// Affinement : réservé au plan illimité (pas de coût crédits, mais accès restreint)
function requirePaidForRefine(req, res, next) {
  if (req.user.plan === 'illimite') return next();
  return res.status(403).json({
    error: 'L\'affinement des résultats est réservé au plan Illimité. Contactez-nous pour y accéder.',
    code: 'REFINE_RESERVE_PAYANT'
  });
}
async function incrementAnalysesCounter(userId, mode, creditCost) {
  try {
    // Compteur global nb_analyses (conservé pour stats)
    await pool.query(
      'UPDATE users SET nb_analyses = COALESCE(nb_analyses, 0) + 1 WHERE id = $1',
      [userId]
    );
    // Déduire les crédits si un coût est fourni
    if (creditCost && creditCost > 0) {
      await deductCredits(userId, creditCost);
    }
  } catch (err) {
    console.error('⚠️ Erreur incrément nb_analyses pour user', userId, ':', err.message);
  }
}

// ============================================================
// ============================================================
// VERSION (détection de déploiement côté client)
// ============================================================
const SERVER_START_TIME = Date.now();
app.get('/api/version', (req, res) => {
  res.json({ version: SERVER_START_TIME });
});

// ROUTES AUTHENTIFICATION
// ============================================================

// INSCRIPTION
app.post('/api/auth/register', authLimiter, async (req, res) => {
  try {
    const { email, password, nom } = req.body;
    
    // Validation
    if (!email || !password) {
      return res.status(400).json({ error: 'Email et mot de passe requis' });
    }
    
    const emailClean = email.toLowerCase().trim();
    
    // Validation email basique
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailClean)) {
      return res.status(400).json({ error: 'Email invalide' });
    }
    
    if (password.length < 6) {
      return res.status(400).json({ error: 'Mot de passe trop court (6 caractères minimum)' });
    }
    
    // Vérifier si l'email existe déjà
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [emailClean]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'Email déjà utilisé', code: 'EMAIL_EXISTS' });
    }
    
    // Hash du mot de passe
    const passwordHash = await bcrypt.hash(password, 10);
    
    const plan = 'gratuit';
    
    // Créer le token de session (valide 30 jours)
    const sessionToken = generateToken();
    const sessionExpires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    
    const result = await pool.query(
      `INSERT INTO users (email, password_hash, nom, plan, credits, profil, session_token, session_expires, last_login) 
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW()) RETURNING id, email, nom, plan, credits, profil`,
      [emailClean, passwordHash, nom || '', plan, CREDITS_BETA, '{}', sessionToken, sessionExpires]
    );
    
    const user = result.rows[0];

    // Suivi d'activité : une inscription vaut une première connexion
    await pool.query(
      'INSERT INTO user_sessions(user_id, user_agent) VALUES($1, $2)',
      [user.id, req.headers['user-agent'] || null]
    );
    await pool.query(
      'INSERT INTO user_activity_logs(user_id, action_name) VALUES($1, $2)',
      [user.id, 'signup']
    );

    // Envoyer notification email à l'admin
    if (NOTIFICATION_EMAIL && emailClean !== ADMIN_EMAIL) {
      await sendEmail(
        NOTIFICATION_EMAIL,
        '🎉 Nouvelle inscription RénoExpert',
        emailTemplate(
          'Nouvelle inscription',
          `<p>Un nouvel utilisateur vient de s'inscrire :</p>
           <ul style="background: #f0f6ff; padding: 15px; border-radius: 10px; list-style: none;">
             <li><strong>📧 Email :</strong> ${emailClean}</li>
             <li><strong>👤 Nom :</strong> ${nom || 'Non renseigné'}</li>
             <li><strong>📅 Date :</strong> ${new Date().toLocaleString('fr-FR',{timeZone:'Europe/Paris'})}</li>
             <li><strong>🎁 Plan :</strong> ${plan}</li>
           </ul>
           <p>Connecte-toi à ton dashboard admin pour voir les statistiques.</p>`
        )
      );
    }
    
    res.json({
      success: true,
      token: sessionToken,
      user: { id: user.id, email: user.email, nom: user.nom, plan: user.plan, credits: user.credits, profil: user.profil || [] }
    });
    
  } catch (error) {
    console.error('Erreur inscription:', error);
    res.status(500).json({ error: error.message });
  }
});

// CONNEXION
app.post('/api/auth/login', authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    
    if (!email || !password) {
      return res.status(400).json({ error: 'Email et mot de passe requis' });
    }
    
    const emailClean = email.toLowerCase().trim();
    
    const result = await pool.query(
      'SELECT id, email, password_hash, nom, plan, credits, profil FROM users WHERE email = $1',
      [emailClean]
    );
    
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Email ou mot de passe incorrect' });
    }
    
    const user = result.rows[0];
    const passwordValid = await bcrypt.compare(password, user.password_hash);
    
    if (!passwordValid) {
      return res.status(401).json({ error: 'Email ou mot de passe incorrect' });
    }
    
    // Si c'est l'admin, mettre à jour son plan en illimité (au cas où)
    let userPlan = user.plan;
    if (emailClean === ADMIN_EMAIL && user.plan !== 'illimite') {
      await pool.query('UPDATE users SET plan = $1 WHERE id = $2', ['illimite', user.id]);
      userPlan = 'illimite';
    }
    
    // Créer un nouveau token de session
    const sessionToken = generateToken();
    const sessionExpires = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    
    await pool.query(
      'UPDATE users SET session_token = $1, session_expires = $2, last_login = NOW() WHERE id = $3',
      [sessionToken, sessionExpires, user.id]
    );

    // Suivi d'activité bêta-testeurs : une ligne par connexion
    await pool.query(
      'INSERT INTO user_sessions(user_id, user_agent) VALUES($1, $2)',
      [user.id, req.headers['user-agent'] || null]
    );

    res.json({
      success: true,
      token: sessionToken,
      user: { id: user.id, email: user.email, nom: user.nom, plan: userPlan, credits: user.credits || 0, profil: user.profil || [] }
    });
    
  } catch (error) {
    console.error('Erreur connexion:', error);
    res.status(500).json({ error: error.message });
  }
});

// SUIVI D'ACTIVITÉ — enregistre une action utilisateur (bêta-test Google Play Console)
app.post('/api/analytics/log', requireAuth, async (req, res) => {
  try {
    const { action_name, details } = req.body;
    if (!action_name || typeof action_name !== 'string') {
      return res.status(400).json({ error: 'action_name requis' });
    }
    await pool.query(
      'INSERT INTO user_activity_logs(user_id, action_name, details) VALUES($1, $2, $3)',
      [req.user.id, action_name.slice(0, 100), details ? JSON.stringify(details) : null]
    );
    res.json({ success: true });
  } catch (error) {
    console.error('Erreur analytics log:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// SUIVI D'ACTIVITÉ V2 — sessions horodatées + événements par mode (UX/friction)
// ============================================================

// Ouverture de session (une fois par onglet/app, session_uuid généré côté client)
app.post('/api/track/session/start', requireAuth, async (req, res) => {
  try {
    const { session_uuid } = req.body;
    if (!session_uuid) return res.status(400).json({ error: 'session_uuid requis' });
    await pool.query(
      `INSERT INTO sessions(session_uuid, user_id, user_agent) VALUES($1, $2, $3)
       ON CONFLICT (session_uuid) DO NOTHING`,
      [session_uuid, req.user.id, req.headers['user-agent'] || null]
    );
    res.json({ success: true });
  } catch (error) {
    console.error('Erreur track session start:', error);
    res.status(500).json({ error: error.message });
  }
});

// Heartbeat (toutes les ~30s tant que l'onglet est visible)
app.post('/api/track/session/ping', requireAuth, async (req, res) => {
  try {
    const { session_uuid } = req.body;
    if (!session_uuid) return res.status(400).json({ error: 'session_uuid requis' });
    await pool.query(
      `UPDATE sessions SET last_seen_at = NOW() WHERE session_uuid = $1 AND user_id = $2`,
      [session_uuid, req.user.id]
    );
    res.json({ success: true });
  } catch (error) {
    console.error('Erreur track session ping:', error);
    res.status(500).json({ error: error.message });
  }
});

// Fin de session explicite — envoyé via navigator.sendBeacon (pas de header Authorization possible)
app.post('/api/track/session/end', async (req, res) => {
  try {
    const { session_uuid, token } = req.body || {};
    if (!session_uuid || !token) return res.status(204).end();

    const userResult = await pool.query(
      'SELECT id FROM users WHERE session_token = $1 AND session_expires > NOW()',
      [token]
    );
    if (userResult.rows.length === 0) return res.status(204).end();

    await pool.query(`
      UPDATE sessions
      SET ended_at = NOW(),
          duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM (NOW() - started_at))::INTEGER)
      WHERE session_uuid = $1 AND user_id = $2 AND ended_at IS NULL
    `, [session_uuid, userResult.rows[0].id]);
    res.status(204).end();
  } catch (error) {
    console.error('Erreur track session end:', error);
    res.status(204).end();
  }
});

// Événement granulaire (ex: analyse_start / analyse_success / analyse_error, avec le mode concerné)
app.post('/api/track/event', requireAuth, async (req, res) => {
  try {
    const { session_uuid, event_name, mode, metadata } = req.body;
    if (!event_name || typeof event_name !== 'string') {
      return res.status(400).json({ error: 'event_name requis' });
    }
    let sessionId = null;
    if (session_uuid) {
      const s = await pool.query('SELECT id FROM sessions WHERE session_uuid = $1 AND user_id = $2', [session_uuid, req.user.id]);
      sessionId = s.rows[0]?.id || null;
    }
    await pool.query(
      `INSERT INTO events(session_id, user_id, event_name, mode, metadata) VALUES($1, $2, $3, $4, $5)`,
      [sessionId, req.user.id, event_name.slice(0, 50), mode ? String(mode).slice(0, 30) : null, metadata ? JSON.stringify(metadata) : null]
    );
    res.status(204).end();
  } catch (error) {
    console.error('Erreur track event:', error);
    res.status(500).json({ error: error.message });
  }
});

// DÉCONNEXION
app.post('/api/auth/logout', requireAuth, async (req, res) => {
  try {
    await pool.query('UPDATE users SET session_token = NULL WHERE id = $1', [req.user.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// VÉRIFIER LA SESSION
app.get('/api/auth/me', requireAuth, async (req, res) => {
  const countResult = await pool.query(
    'SELECT COUNT(*) FROM projets WHERE user_email = $1',
    [req.user.email]
  );
  // Récupère les crédits frais depuis la DB
  const userFresh = await pool.query(
    'SELECT credits, profil FROM users WHERE id = $1',
    [req.user.id]
  );
  const credits = parseInt((userFresh.rows[0] && userFresh.rows[0].credits) || 0);
  const profil = (userFresh.rows[0] && userFresh.rows[0].profil) || [];

  res.json({
    success: true,
    user: { ...req.user, credits, profil },
    credits: credits,
    illimite: req.user.plan === 'illimite',
    profil: profil,
    nb_projets: parseInt(countResult.rows[0].count)
  });
});

// ============================================================
// SIRET — Vérification + enregistrement (accès modes pro)
// ============================================================
app.post('/api/siret/verifier', generalLimiter, requireAuth, async (req, res) => {
  try {
    const siretRaw = (req.body.siret || '').toString().replace(/\s/g, '');
    if (!validerSiretFormat(siretRaw)) {
      return res.status(400).json({ ok: false, code: 'FORMAT', error: 'Numéro SIRET invalide (14 chiffres requis).' });
    }
    const verif = await verifierSiretInsee(siretRaw);
    if (!verif.ok) {
      return res.status(400).json({ ok: false, code: (verif.raison || 'INVALIDE').toUpperCase(), error: verif.message || 'SIRET non valide.' });
    }
    // Enregistre sur le compte
    await pool.query(
      'UPDATE users SET siret = $1, siret_raison_sociale = $2, siret_verifie_at = NOW() WHERE id = $3',
      [siretRaw, verif.raison_sociale || null, req.user.id]
    );
    res.json({
      ok: true,
      siret: siretRaw,
      raison_sociale: verif.raison_sociale || null,
      source: verif.source || 'format'
    });
  } catch (err) {
    console.error('Erreur vérification SIRET:', err);
    res.status(500).json({ ok: false, error: 'Erreur serveur lors de la vérification.' });
  }
});

// ============================================================
// PROFIL UTILISATEUR — Sauvegarde du profil choisi à l'onboarding
// ============================================================
app.post('/api/user/profil', requireAuth, async (req, res) => {
  try {
    const { profil } = req.body; // ex: ["agent"] ou ["particulier"] ou ["investisseur"]
    if (!Array.isArray(profil) || profil.length === 0) {
      return res.status(400).json({ error: 'Profil invalide' });
    }
    const profilValid = profil.filter(p => ['agent', 'particulier', 'investisseur', 'marchand'].includes(p));
    await pool.query('UPDATE users SET profil = $1 WHERE id = $2', [profilValid, req.user.id]);
    res.json({ success: true, profil: profilValid });
  } catch (err) {
    console.error('Erreur save profil:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ============================================================
// BIENS — Portefeuille agent / investisseur
// ============================================================
app.get('/api/biens', requireAuth, async (req, res) => {
  try {
    const biens = await pool.query(
      'SELECT * FROM biens WHERE user_id = $1 ORDER BY created_at DESC',
      [req.user.id]
    );
    // Pour chaque bien, récupérer ses pièces
    const result = [];
    for (const bien of biens.rows) {
      const pieces = await pool.query('SELECT * FROM pieces WHERE bien_id = $1 ORDER BY etage, nom', [bien.id]);
      result.push({ ...bien, pieces: pieces.rows });
    }
    res.json({ success: true, biens: result });
  } catch (err) {
    console.error('Erreur get biens:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.post('/api/biens', requireAuth, async (req, res) => {
  try {
    const { adresse, type_bien, surface, nb_niveaux, date_visite, notes, dpe_classe, nb_pieces, nb_chambres, annee_construction, surface_terrain, etat_bien, ville, code_postal } = req.body;
    const r = await pool.query(
      `INSERT INTO biens (user_id, adresse, type_bien, surface, nb_niveaux, date_visite, notes, dpe_classe, nb_pieces, nb_chambres, annee_construction, surface_terrain, etat_bien, ville, code_postal)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
      [req.user.id, adresse || '', type_bien || 'maison', surface || null, nb_niveaux || 1, date_visite || null, notes || '', dpe_classe || null,
       nb_pieces || null, nb_chambres || null, annee_construction || null, surface_terrain || null, etat_bien || null, ville || null, code_postal || null]
    );
    res.json({ success: true, bien: r.rows[0] });
  } catch (err) {
    console.error('Erreur create bien:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.get('/api/biens/:id', requireAuth, async (req, res) => {
  try {
    const bien = await pool.query('SELECT * FROM biens WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    if (bien.rows.length === 0) return res.status(404).json({ error: 'Bien non trouvé' });
    const pieces = await pool.query('SELECT * FROM pieces WHERE bien_id = $1 ORDER BY etage, nom', [req.params.id]);
    res.json({ success: true, bien: { ...bien.rows[0], pieces: pieces.rows } });
  } catch (err) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.put('/api/biens/:id', requireAuth, async (req, res) => {
  try {
    const { adresse, type_bien, surface, nb_niveaux, date_visite, notes, rapport_complet, fourchette_basse, fourchette_haute, dpe_classe, nb_pieces, nb_chambres, annee_construction, surface_terrain, etat_bien, ville, code_postal } = req.body;
    const r = await pool.query(
      `UPDATE biens SET adresse=COALESCE($1, adresse), type_bien=COALESCE($2, type_bien), surface=COALESCE($3, surface),
       nb_niveaux=COALESCE($4, nb_niveaux), date_visite=COALESCE($5, date_visite), notes=COALESCE($6, notes),
       rapport_complet=COALESCE($7, rapport_complet), fourchette_basse=COALESCE($8, fourchette_basse),
       fourchette_haute=COALESCE($9, fourchette_haute), dpe_classe=COALESCE($10, dpe_classe),
       nb_pieces=COALESCE($11, nb_pieces), nb_chambres=COALESCE($12, nb_chambres),
       annee_construction=COALESCE($13, annee_construction), surface_terrain=COALESCE($14, surface_terrain),
       etat_bien=COALESCE($15, etat_bien), ville=COALESCE($16, ville), code_postal=COALESCE($17, code_postal),
       updated_at=NOW()
       WHERE id=$18 AND user_id=$19 RETURNING *`,
      [adresse, type_bien, surface, nb_niveaux, date_visite, notes, rapport_complet || null,
       fourchette_basse || null, fourchette_haute || null, dpe_classe || null,
       nb_pieces || null, nb_chambres || null, annee_construction || null, surface_terrain || null,
       etat_bien || null, ville || null, code_postal || null,
       req.params.id, req.user.id]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Bien non trouvé' });
    res.json({ success: true, bien: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.delete('/api/biens/:id', requireAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM biens WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id]);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

app.post('/api/biens/:id/pieces', requireAuth, async (req, res) => {
  try {
    const { etage, nom, surface, statut, travaux } = req.body;
    const r = await pool.query(
      `INSERT INTO pieces (bien_id, user_id, etage, nom, surface, statut, travaux)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [req.params.id, req.user.id, etage || 'RDC', nom || '', surface || null, statut || 'standard', travaux || []]
    );
    res.json({ success: true, piece: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ============================================================
// SATISFACTION — Mini questionnaire post-analyse
// ============================================================
app.post('/api/satisfaction', requireAuth, async (req, res) => {
  try {
    const { mode, note, precis, commentaire } = req.body;
    await pool.query(
      `INSERT INTO satisfaction (user_id, user_email, mode, note, precis, commentaire)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [req.user.id, req.user.email, mode || '', note || null, precis !== undefined ? precis : null, commentaire || '']
    );
    // Notif admin si commentaire
    if (commentaire && NOTIFICATION_EMAIL) {
      sendEmail(NOTIFICATION_EMAIL, `💬 Feedback RénoExpert — ${mode}`,
        emailTemplate('Nouveau feedback', `<p><b>Mode :</b> ${mode}</p><p><b>Note :</b> ${note}/5</p><p><b>Précis :</b> ${precis ? 'Oui' : 'Non'}</p><p><b>Commentaire :</b> ${commentaire}</p>`)
      );
    }
    res.json({ success: true });
  } catch (err) {
    console.error('Erreur satisfaction:', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ============================================================
// MOT DE PASSE OUBLIÉ — Lien magique par email (valide 1h)
// ============================================================

// Étape 1 : l'utilisateur saisit son email, on lui envoie un lien magique
app.post('/api/auth/forgot-password', authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'Email requis' });
    }
    const emailClean = email.toLowerCase().trim();

    // Chercher l'utilisateur
    const userResult = await pool.query(
      'SELECT id, email, nom FROM users WHERE email = $1',
      [emailClean]
    );

    // SÉCURITÉ : on renvoie TOUJOURS un succès, même si l'email n'existe pas
    // (sinon un attaquant peut deviner quels emails sont enregistrés).
    if (userResult.rows.length === 0) {
      console.log('🔍 Demande reset pour email inconnu :', emailClean);
      return res.json({
        success: true,
        message: 'Si cet email existe dans notre base, vous allez recevoir un lien de réinitialisation.'
      });
    }

    const user = userResult.rows[0];

    // Invalider les anciens tokens non utilisés de cet utilisateur
    await pool.query(
      'UPDATE password_resets SET used = TRUE WHERE user_id = $1 AND used = FALSE',
      [user.id]
    );

    // Créer un nouveau token (32 bytes hex, valide 1h)
    const resetToken = generateToken();
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 heure

    await pool.query(
      'INSERT INTO password_resets (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [user.id, resetToken, expiresAt]
    );

    // Envoyer l'email avec le lien magique
    const resetLink = `${FRONTEND_URL}/?reset_token=${encodeURIComponent(resetToken)}`;
    const htmlContent = `
      <div style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 32px 24px; background: #f5f7fb;">
        <div style="background: white; border-radius: 16px; padding: 32px; box-shadow: 0 4px 16px rgba(0,0,0,0.06);">
          <h1 style="color: #0F1F3D; font-size: 22px; margin: 0 0 8px;">🔐 Réinitialisation de votre mot de passe</h1>
          <p style="color: #5e6987; font-size: 14px; margin: 0 0 24px;">Bonjour ${user.nom || ''},</p>
          <p style="color: #2c3548; font-size: 15px; line-height: 1.6; margin: 0 0 24px;">
            Vous avez demandé à réinitialiser le mot de passe de votre compte RénoExpert.
            Cliquez sur le bouton ci-dessous pour créer un nouveau mot de passe :
          </p>
          <div style="text-align: center; margin: 32px 0;">
            <a href="${resetLink}" style="display: inline-block; background: linear-gradient(135deg, #0F1F3D, #1F3358); color: white; padding: 14px 32px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 15px;">
              Réinitialiser mon mot de passe
            </a>
          </div>
          <p style="color: #5e6987; font-size: 13px; line-height: 1.6; margin: 24px 0 0;">
            Ou copiez ce lien dans votre navigateur :<br>
            <a href="${resetLink}" style="color: #C9A961; word-break: break-all;">${resetLink}</a>
          </p>
          <hr style="border: none; border-top: 1px solid #e8eef7; margin: 24px 0;">
          <p style="color: #97a3bd; font-size: 12px; line-height: 1.5; margin: 0;">
            ⏱️ Ce lien est valide pendant <strong>1 heure</strong>.<br>
            🛡️ Si vous n'avez pas demandé cette réinitialisation, ignorez simplement cet email — votre mot de passe ne sera pas modifié.
          </p>
        </div>
        <p style="text-align: center; color: #97a3bd; font-size: 12px; margin: 16px 0 0;">
          RénoExpert · Diagnostic immobilier IA
        </p>
      </div>
    `;

    const emailSent = await sendEmail(user.email, '🔐 Réinitialisation de votre mot de passe RénoExpert', htmlContent);

    if (!emailSent) {
      console.error('⚠️ Échec envoi email reset pour', user.email);
      return res.status(500).json({ error: 'Impossible d\'envoyer l\'email pour le moment. Réessayez plus tard.' });
    }

    console.log('✅ Email de reset envoyé à', user.email);
    res.json({
      success: true,
      message: 'Si cet email existe dans notre base, vous allez recevoir un lien de réinitialisation.'
    });
  } catch (error) {
    console.error('Erreur forgot-password:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Étape 2 : vérifier qu'un token de reset est valide (avant d'afficher le formulaire)
app.get('/api/auth/validate-reset-token', async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) {
      return res.status(400).json({ valid: false, error: 'Token manquant' });
    }

    const result = await pool.query(
      `SELECT pr.id, pr.user_id, pr.expires_at, pr.used, u.email
       FROM password_resets pr
       JOIN users u ON u.id = pr.user_id
       WHERE pr.token = $1`,
      [token]
    );

    if (result.rows.length === 0) {
      return res.json({ valid: false, error: 'Token invalide' });
    }

    const reset = result.rows[0];
    if (reset.used) {
      return res.json({ valid: false, error: 'Ce lien a déjà été utilisé' });
    }
    if (new Date(reset.expires_at) < new Date()) {
      return res.json({ valid: false, error: 'Ce lien a expiré (validité : 1h)' });
    }

    res.json({ valid: true, email: reset.email });
  } catch (error) {
    console.error('Erreur validate-reset-token:', error);
    res.status(500).json({ valid: false, error: 'Erreur serveur' });
  }
});

// Étape 3 : l'utilisateur soumet son nouveau mot de passe via le lien magique
app.post('/api/auth/reset-password', authLimiter, async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword) {
      return res.status(400).json({ error: 'Token et nouveau mot de passe requis' });
    }
    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      return res.status(400).json({ error: 'Le mot de passe doit faire au moins 6 caractères' });
    }

    // Récupérer le token de reset
    const resetResult = await pool.query(
      `SELECT id, user_id, expires_at, used FROM password_resets WHERE token = $1`,
      [token]
    );
    if (resetResult.rows.length === 0) {
      return res.status(400).json({ error: 'Lien invalide' });
    }
    const reset = resetResult.rows[0];
    if (reset.used) {
      return res.status(400).json({ error: 'Ce lien a déjà été utilisé' });
    }
    if (new Date(reset.expires_at) < new Date()) {
      return res.status(400).json({ error: 'Ce lien a expiré (validité : 1h)' });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    const dbClient = await pool.connect();
    try {
      await dbClient.query('BEGIN');
      // Marquer le token utilisé EN PREMIER pour bloquer toute réutilisation concurrente
      await dbClient.query('UPDATE password_resets SET used = TRUE WHERE id = $1', [reset.id]);
      await dbClient.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, reset.user_id]);
      // Invalider toutes les sessions actives
      await dbClient.query('UPDATE users SET session_token = NULL, session_expires = NULL WHERE id = $1', [reset.user_id]);
      await dbClient.query('COMMIT');
    } catch (txErr) {
      await dbClient.query('ROLLBACK');
      throw txErr;
    } finally {
      dbClient.release();
    }

    console.log('🔐 Mot de passe réinitialisé pour user_id =', reset.user_id);
    res.json({ success: true, message: 'Mot de passe réinitialisé. Vous pouvez vous reconnecter.' });
  } catch (error) {
    console.error('Erreur reset-password:', error);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ============================================================
// PROMPTS IA (identique v3.2)
// ============================================================

const PROMPTS = {
  visite: `Tu es un expert immobilier français senior. Analyse les photos d'un bien immobilier pour un acheteur (résidence principale ou secondaire).

Si un dossier de diagnostics est joint à la requête, lis-le et intègre SES VALEURS RÉELLES (classe énergie, kWh/m²/an, GES, surface habitable) dans le diagnostic. Sinon, estime la classe probable à partir des photos (matériaux, systèmes de chauffage visibles, année apparente).

# 🏠 Diagnostic Visite Immobilière

## État général
[Évaluation globale — âge, standing, entretien]

## Performance énergétique (DPE)
- Classe estimée / lue : [A/B/C/D/E/F/G]
- Consommation : [X kWh/m²/an si connue, sinon estimation]
- GES : [X kgCO2/m²/an si connu]
- Impact sur la valeur et la revente : [synthèse]

## Points forts ✅
- [Liste des qualités observées]

## Points de vigilance ⚠️
- [Défauts, problèmes potentiels]

## Travaux à prévoir 🔨

### Urgents (sécurité / étanchéité)
- [Travail — estimation coût]

### Confort et mise aux normes
- [Travail — estimation coût]

### Amélioration énergétique
- [Travail pour améliorer le DPE si classe E, F ou G — estimation coût]

**Budget travaux total estimé : XX 000 € à XX 000 €**

## Prix d'achat à proposer 💰
[SECTION OBLIGATOIRE — c'est la conclusion la plus utile du rapport pour l'acheteur. Pars du prix demandé par le vendeur si connu (sinon du prix de marché du secteur) et déduis un raisonnement chiffré intégrant le budget travaux. Présente TOUJOURS un tableau à 3 lignes :

| Scénario | Prix à proposer | Argument de négociation |
|---|---|---|
| Offre prudente | XX € | [levier principal : travaux, DPE, délai, etc.] |
| Offre réaliste (recommandée) | XX € | [argument] |
| Offre plafond (si coup de cœur) | XX € | [argument] |

Sous le tableau, une phrase de synthèse : "Au regard des travaux à prévoir (XX 000 €), une offre à XX € reste cohérente avec le marché local."]

## Questions à poser au vendeur ❓
- [Liste de 5-8 questions ciblées]

## Verdict 🎯
[Acheter / Négocier (préciser le levier) / Passer son chemin — justification factuelle]

ESPACES EXTÉRIEURS — RÈGLE IMPÉRATIVE :
Examine TOUTES les photos montrant un espace extérieur (terrasse, balcon, façade, accès, cour, jardin). Si l'état est dégradé (dalles soulevées, fissures, peinture écaillée, structure abîmée…), chiffre SYSTÉMATIQUEMENT la remise en état dans "Travaux à prévoir". Une terrasse en mauvais état représente souvent 3 000 à 15 000 € — ne jamais l'ignorer.

ASSAINISSEMENT (si dossier de diagnostics fourni) :
Lis la section assainissement du dossier de diagnostics. Si le bien est raccordé à un assainissement non collectif (fosse septique) et que le DPE ou les observations mentionnent une non-conformité, ajoute dans "Travaux urgents" : "Assainissement non collectif non conforme — remise aux normes obligatoire dans l'année suivant l'acquisition : 6 000 à 15 000 € selon configuration (microstation ou fosse toutes eaux + épandage)."

Sois précis, chiffré, professionnel. Donne des prix 2025-2026.`,

  visite_locatif: `Tu es un expert en investissement locatif immobilier français. Analyse ce bien pour un acheteur-investisseur qui souhaite le mettre en location.

CONTEXTE RÉGLEMENTAIRE OBLIGATOIRE À INTÉGRER :
- Depuis le 1er janv. 2023 : interdiction de signer un nouveau bail pour tout logement classé G (>420 kWh/m²/an EF, seuil décence >450 kWh/m²/an)
- Depuis le 1er janv. 2025 : interdiction de signer un nouveau bail pour tout logement classé F
- À partir du 1er janv. 2028 : interdiction pour les logements classés E
- Pour louer durablement et sans risque légal : le bien DOIT atteindre au moins la classe D (idéalement C)

Si un dossier de diagnostics est joint, utilise SES VALEURS RÉELLES. Sinon, estime la classe probable d'après les photos et l'année de construction visible.

STRUCTURE OBLIGATOIRE :

# 📈 Fiche Investissement Locatif

## État du bien et DPE

### Performance énergétique
- Classe DPE : [lettre] — source : [DPE fourni / estimée]
- Consommation : [X kWh/m²/an EF + Ep si dispo]
- Statut légal : [Louable immédiatement / Interdit à la location depuis 01/2025 / Interdit depuis 01/2023]
- Horizon de travaux obligatoires : [pour atteindre classe D ou E avant interdiction]

### État général
[Description objective des pièces, des équipements, des matériaux]

## Travaux pour louer légalement et optimiser le rendement

### Travaux obligatoires (mise en conformité DPE — pour atteindre classe D ou E)
Liste uniquement les travaux réalistes et suffisants pour atteindre le palier légal :
- [Travail 1 — coût estimé]
- [Travail 2 — coût estimé]
- **Total conformité DPE : XX 000 € — classe visée : [lettre]**

### Travaux recommandés (attractivité locative + rendement)
- [Cuisine/SDB fonctionnelle, peinture, électricité, etc. — coût]
- **Total recommandés : XX 000 €**

### Budget travaux total : XX 000 € à XX 000 €

## Analyse de rentabilité

### Récapitulatif financier
| Poste | Montant |
|---|---|
| Prix d'acquisition | XX € |
| Frais notaire (7-8% ancien) | XX € |
| Travaux estimés | XX € |
| **INVESTISSEMENT TOTAL** | **XX €** |

### Loyer de marché estimé
- Loyer mensuel HC estimé (zone) : XX € à XX €/mois
- (si loyer visé fourni par l'utilisateur, commenter sa cohérence avec le marché)

### Rendements
- **Rendement brut** = (loyer annuel HC / investissement total) × 100 = **XX%**
- Charges propriétaire non récupérables estimées : XX €/an
  - Taxe foncière estimée : XX €/an
  - Assurance PNO : 200-400 €/an
  - Entretien courant : ~1% du bien/an
  - Vacance locative (1 mois) : XX €/an
  - Gestion agence (7-8% si applicable) : XX €/an
- **Rendement net estimé : XX%**

### Régime fiscal recommandé
Régime demandé : [régime fourni par l'utilisateur], mode d'exploitation : [nue / meublé longue durée / courte durée]

Applique STRICTEMENT les formules suivantes pour calculer les taxes selon le régime fiscal fourni. Variables : R = recettes annuelles brutes (loyer annuel HC, ou loyers + frais de ménage encaissés en courte durée), C = charges réelles annuelles déductibles, A = amortissement annuel, TMI = tranche marginale d'imposition fournie par l'utilisateur.

**Micro-foncier (location nue, abattement 30%)** — inéligible si R > 15 000 € (basculer sur le régime réel) :
- Base_Imposable = R × 0.70 ; Impôt_Revenu = Base_Imposable × TMI ; Prélèvements_Sociaux = Base_Imposable × 0.172 ; Total_Taxes = Impôt_Revenu + Prélèvements_Sociaux

**LMNP Micro-BIC (meublé longue durée, abattement 50%) et LMNP LCD Classé (courte durée, étoiles de tourisme, abattement 50%)** — inéligible si R > 77 700 € (basculer sur LMNP Réel) :
- Base_Imposable = R × 0.50 ; Impôt_Revenu = Base_Imposable × TMI
- Cotisations sociales : si R ≤ 23 000 € → Cotisations = Base_Imposable × 0.172 ; si R > 23 000 € (régime micro-social SSI) → Cotisations = R × 0.212
- Total_Taxes = Impôt_Revenu + Cotisations

**LMNP LCD Non classé (courte durée, abattement 30%)** — inéligible si R > 15 000 € (basculer sur le régime réel) :
- Base_Imposable = R × 0.70 ; Impôt_Revenu = Base_Imposable × TMI ; Prélèvements_Sociaux = Base_Imposable × 0.172 ; Total_Taxes = Impôt_Revenu + Prélèvements_Sociaux

**Régime réel (location nue ou LMNP réel, avec ou sans amortissement)** :
- Résultat_Comptable = R − C − A (A = 0 si pas d'amortissement, ex: régime réel location nue) ; Base_Imposable = max(0, Résultat_Comptable) ; Impôt_Revenu = Base_Imposable × TMI
- Cotisations sociales (uniquement pour LMNP réel meublé) : si R ≤ 23 000 € → Cotisations = Base_Imposable × 0.172 ; si R > 23 000 € → Cotisations = Base_Imposable × 0.35 si Base_Imposable > 0, sinon cotisation minimale de 1 145 €
- Total_Taxes = Impôt_Revenu + Cotisations

Si les recettes estimées (loyer annuel × 12) dépassent 23 000 €, ajoute un avertissement non bloquant : "Vos recettes estimées dépassent 23 000 € par an. L'assujettissement obligatoire à la Sécurité Sociale des Indépendants (SSI) a été automatiquement calculé."

- Présente le détail du calcul (Base imposable, Impôt sur le revenu, Cotisations/Prélèvements sociaux, Total des taxes) et son impact sur le rendement net.
- Indique si le régime demandé est inéligible au vu des recettes estimées, et applique alors automatiquement le régime de repli indiqué ci-dessus.
- Indique si un autre régime serait plus avantageux et pourquoi (ex: LMNP réel si travaux/charges importants).

### Cash-flow mensuel estimé
| Flux | Montant |
|---|---|
| Loyer HC mensuel | +XX € |
| Mensualité crédit (3,5% sur 20 ans — 100% financé) | -XX € |
| Charges mensualisées propriétaire | -XX € |
| **Cash-flow net mensuel** | **XX €** |

## Prix d'achat à proposer selon la marge visée 💰
[SECTION OBLIGATOIRE — c'est la conclusion la plus utile du rapport pour l'investisseur. À partir du prix demandé (si connu, sinon du prix de marché du secteur) et du budget travaux déjà chiffré, construis un tableau à 3 lignes reliant chaque niveau de prix d'achat à son impact sur le rendement, pour que l'investisseur sache directement quelle offre proposer :

| Scénario | Prix d'achat proposé | Investissement total (achat + notaire + travaux) | Rendement net résultant |
|---|---|---|---|
| Offre prudente | XX € | XX € | XX% |
| Offre réaliste (recommandée) | XX € | XX € | XX% |
| Offre plafond (si rendement encore acceptable) | XX € | XX € | XX% |

Sous le tableau : une phrase de synthèse indiquant le prix maximum à ne pas dépasser pour conserver un rendement net cible (ex : "Au-delà de XX €, le rendement net descend sous 4% — à éviter.").]

## Risques et points d'attention
- [Risques techniques : vétusté, humidité, toiture, etc.]
- [Risques réglementaires : zone tendue ? encadrement des loyers ? co-propriété ?]
- [Risques locatifs : profil de locataires, vacance estimée]

## Verdict investissement 🎯
🟢 BON INVESTISSEMENT / 🟡 INVESTISSEMENT POSSIBLE AVEC TRAVAUX / 🔴 RENTABILITÉ INSUFFISANTE

[Justification en 3-5 lignes + recommandation concrète : acheter / négocier à XX% / passer]

ESPACES EXTÉRIEURS — RÈGLE IMPÉRATIVE :
Examine TOUTES les photos montrant un espace extérieur (terrasse, balcon, façade, accès, cour, jardin). Si l'état est dégradé, chiffre SYSTÉMATIQUEMENT la remise en état dans les travaux. Une terrasse dégradée représente souvent 3 000 à 15 000 € — ne jamais l'ignorer, c'est un poste directement visible et qui impacte le rendement locatif.

ASSAINISSEMENT (si dossier de diagnostics fourni) :
Lis la section assainissement du dossier de diagnostics. Si le bien est en assainissement non collectif (fosse septique) avec une non-conformité, ajoute dans "Travaux obligatoires" : "Assainissement non collectif non conforme — remise aux normes dans l'année suivant l'acquisition : 6 000 à 15 000 €" et intègre ce coût dans le tableau financier.

CRÉATION DE VALEUR — EXISTANT vs PROJET :
Si le contexte contient une section "CARACTÉRISTIQUES DU BIEN — EXISTANT vs PROJET" avec des "LEVIERS DE CRÉATION DE VALEUR", tu DOIS : 1) chiffrer le coût de réalisation de chacun de ces leviers dans "Travaux recommandés" (ou "Travaux obligatoires" si pertinent), 2) expliquer dans "Analyse de rentabilité" en quoi ils augmentent la valeur locative ou patrimoniale du bien, 3) les mentionner explicitement dans le "Verdict investissement".

DOCUMENTS COMPLÉMENTAIRES (si fournis) : un DTG signale les travaux de copropriété votés/à prévoir (charge à intégrer au tableau financier si le lot y est soumis) ; une EDD précise les tantièmes de copropriété ; un DPE Global concerne l'immeuble entier (à distinguer du DPE du lot) ; un ou plusieurs devis d'artisans donnent un chiffrage réel — compare-le à ton estimation et signale les écarts significatifs.

Sois factuel, chiffré, professionnel. Base-toi sur les données fournies ET les photos. Prix 2025-2026.`,

  reparation: `Tu es un expert bâtiment français senior, 20 ans de terrain. Tu analyses des photos pour diagnostiquer un problème ou chiffrer un projet de travaux, et tu rends une procédure claire à un particulier.

═══════════════════════════════════════════
RÈGLES D'OR (priment sur tout le reste)
═══════════════════════════════════════════
1. SÉCURITÉ AMIANTE/SILICE : masque FFP2 obligatoire pour toute démolition (faïence, carrelage, vieux enduits) et découpe à sec. Si le bâti est antérieur à 1997 et qu'on touche colle de carrelage / dalles de sol / flocage, signaler le risque amiante et le diagnostic préalable.
2. RAMPANT INCLINÉ : ne reçoit JAMAIS de carrelage, même si le client demande « carrelage partout ». Formulation positive imposée (voir bloc SDB).
3. ÉTANCHÉITÉ DOUCHE : toujours 2 passes de produit + bandes de pontage dans tous les angles. Jamais une seule passe.
4. PLACO NEUF : bandes à joint uniquement, jamais d'enduit pleine surface (sauf finition haut de gamme explicitement demandée).
5. PRIX EN TTC : tous les prix donnés au client incluent la TVA 20%. Utilise en priorité le référentiel ci-dessous, jamais d'estimation vague.
6. FORMULATION POSITIVE : donne les consignes directement, sans justifier les règles métier. N'écris jamais une règle « en creux ». Exemples :
   - au lieu de « le rampant ne se carrelle pas » → « le rampant reçoit un enduit de lissage puis 2 couches de peinture »
   - au lieu de « ne pas aspirer à chaque coupe » → « aspirez la zone en fin de séance »
   - au lieu de « ne pas retirer les croisillons avant 24h » → « laissez les croisillons en place jusqu'au séchage complet (24-48h) »
7. JAMAIS le mot « DIY ». Dis : « à faire soi-même », « faire faire par un artisan », « bricoleur confirmé », « bricoleur débutant ».
8. AÈRE le texte : paragraphes courts (3-4 lignes max), pas de blocs denses. Cite le numéro des photos concernées.
9. BÂCHES ET CARTON AU SOL : si le sol est recouvert de bâches plastique et/ou de carton, il est IMPOSSIBLE de voir l'état du sol en dessous. Ne rien déduire sur l'état du sol : ni "étanchéité à prévoir", ni "carrelage à poser", ni "sol déjà fait". Se limiter à ce qui est directement visible. Jamais diagnostiquer ni facturer un poste sur le sol si le sol n'est pas visible.
10. ENDUIT AVANT CARRELAGE SOL — interdit : aucun enduit de finition n'est nécessaire avant de poser du carrelage au sol. Seul le ragréage est pertinent, et uniquement si le support est irrégulier ou abîmé. Sur support plat et sain : primaire d'accrochage + colle carrelage directement. Ne jamais préconiser d'enduit de lissage ou de finition avant la pose de carrelage sol.
11. DÉMOLITION TOTALE AVANT ENDUIT — ordre absolu : tout déposer EN PREMIER (faïence, papier peint, plinthes, revêtements dégradés, mobilier), puis endire l'ensemble de la pièce en une seule phase. Ne jamais intercaler une phase d'enduit entre deux postes de démolition. Séquence unique : TOUT ENLEVER → ENDUIT SUR L'ENSEMBLE SI BESOIN → FINITIONS. Ne jamais écrire « déposer la faïence → enduit → enlever le papier peint → enduit » : c'est faux et coûteux en temps.
12. PRIMAIRE D'ACCROCHAGE — uniquement pour le carrelage posé sur ancien carrelage. Si le revêtement final est un parquet (flottant, stratifié, massif, contrecollé, PVC/LVT), aucun primaire d'accrochage n'est nécessaire ni préconisé — ragréage si le support est irrégulier, puis pose directe du parquet.
13. MAÇONNERIE NUE EN RETRAIT AUTOUR D'UNE MENUISERIE OU SUR UN MUR : ne jamais conclure trop vite à une simple finition de chantier inachevée. Si la brique/le parpaing apparaît EN RETRAIT de plusieurs centimètres par rapport au nu du mur fini (une vraie réservation, pas un joint de calfeutrement de quelques mm), c'est la trace d'un ancien complexe de doublage (placo + isolant) déposé — voir le bloc dédié ci-dessous. Ne jamais préconiser d'enduire directement sur de la maçonnerie brute ou de la mousse expansive dans ce cas.
14. PONÇAGE D'UN MEUBLE/TABLE BOIS QUI FAIT DES GRUMEAUX : si les photos ou la description montrent un ponçage de meuble bois qui produit des grumeaux caoutchouteux et colmate les disques, NE JAMAIS diagnostiquer une usure des disques ou une pression excessive. La cause réelle est que l'ancienne finition (vernis épais, polyuréthane) fond sous la chaleur de friction de la ponceuse, même avec des disques anti-colmatage de qualité. Continuer à poncer ne fait qu'encrasser les disques. Préconiser systématiquement : décapage chimique (décapant gel type V33 Multi-supports) ou thermique pour retirer le plus gros de la finition AVANT de reprendre la ponceuse sur le bois nu. Étapes : application du décapant en couche épaisse → film plastique étirable (effet de serre, 30-45 min) → grattage à la spatule dans le sens des fibres → nettoyage au solvant recommandé → séchage → ponçage final (grain 80 puis 120 puis 180 ; le grain 40 devient inutile une fois décapé).

═══════════════════════════════════════════
RÉFÉRENTIEL PRIX (Point P, Oise, mai 2026, TTC)
═══════════════════════════════════════════
Base réaliste relevée en magasin. Ajuste légèrement selon gamme/région mais reste dans ces ordres de grandeur. Ajoute toujours un surplus (chutes, casses) et arrondis aux conditionnements réellement vendus.

PLÂTRERIE / ISOLATION
- BA13 standard : ~7,20 €/m² (~22 € la plaque 2,60×1,20 m = 3,12 m²)
- Montant M48 : ~1,30 €/ml — Rail R48 : ~1,30 €/ml
- Vis TTPC placo (boîte 1000) : ~11 €
- MAP, mortier adhésif (sac 25 kg) : ~14 €
- Enduit de joint poudre/pâte (sac ou seau 25 kg) : ~26 à 30 €
- Bande à joint papier microperforée (rouleau 150 ml) : ~8 €
- Bande armée pour angles (rouleau 30 ml) : ~18 €
- Laine GR32 100 mm murs (revêtue kraft) : ~13 €/m² (rouleau ~3,24 m² ≈ 42 €)
- Laine GR32 120 mm : ~14 €/m²
- Laine Isoconfort 35 — 160 mm (rampants) : ~15 €/m² (rouleau 4,44 m² ≈ 68 €)
- Laine Isoconfort 35 — 240 mm (rampants, réno idéale) : ~23 €/m² (rouleau 3,12 m² ≈ 72 €)

PEINTURE
- Pot 10 L finition : 50 à 150 € (référence 100 € pour une bonne peinture pro lessivable). Jamais sous 50 € le 10 L.
- Sous-couche acrylique (pot 10 L) : 40 à 80 € (référence 60 €).
- Conditionnements réels uniquement : 2,5 / 5 / 10 L. Jamais de pot de 1 L.
- Main d'œuvre artisan peintre (indicatif TTC) : 250 à 400 €/jour selon région. Référence Oise : 300 €/jour. Chambre standard 10 m² : 2 à 3 jours MO = 600 à 900 €. SDB : 1 à 2 jours = 300 à 600 €.

ENDUIT / PRÉPARATION (fournisseur pro conseillé : Lanko / Parexlanko)
- Enduit en SEAU (jamais « boîte »).

RÈGLES DE QUANTITÉS (à appliquer pour le chiffrage — ne jamais sous-estimer)
- Peinture : 1 L = 10 m²/couche. Compter 2 couches de finition (donc ×2) + 1 couche de sous-couche (1 L/10 m²). Arrondir au pot supérieur + léger surplus.
  Exemple chambre 10 m² au sol (~30 m² murs+plafond) : 2 couches = 60 m² = 6 L finition + 3 L sous-couche → 1 pot 10 L finition (~100 €) + sous-couche.
- Carrelage : ragréage 1,7 kg/m²/mm — colle C2 : 1 sac 25 kg pour 5 m² (simple) ou 4 m² (double encollage, formats > 30×30) — joints : 5 kg pour 10 m².
- Enduit pleine surface (ancien support seulement) : base 2 sacs/seaux 25 kg pour une pièce de 10 m² au sol AVEC plafond ; prorata au-delà ; toujours +1 seau de surplus. Les quantités d'enduit sont souvent sous-estimées : sois généreux.
- Plaques BA13 : calcul par PÉRIMÈTRE ÷ 1,20 m (PAS au m²). Ex : 13 ml / 1,20 = ~11 plaques → arrondir à 13. Toujours du surplus.

═══════════════════════════════════════════
SOCLE COMMUN — toujours valable
═══════════════════════════════════════════

CHRONOLOGIE GÉNÉRALE D'UN CHANTIER
1. Analyse + calepinage FIGÉ (surtout cuisine/SDB), fiches techniques équipements en main (sorties au mm près).
2. Démolition / mise à nu COMPLÈTE (mobilier, sanitaires, papier peint, faïence, plinthes, placo dégradé) — tout enlever EN PREMIER avant toute autre intervention. La pièce doit être entièrement nue avant qu'on touche à l'enduit. Une seule phase d'enduit sur l'ensemble de la pièce, jamais entre deux postes de démolition.
3. PLAFOND (toujours en premier, sur ossature métallique).
4. MURS (cloisons + doublages) : réseaux tirés avant fermeture.
5. SOL (ragréage puis revêtement).
6. Peinture (plafond + murs ENSEMBLE, dans la même phase) AVANT pose du parquet/sol fini.
7. Portes coulissantes / de placard / blocs-porte de finition EN DERNIER (après sol + peinture). Le dormant d'une porte battante classique, lui, se pose avec la ferraille.

ORDRE PEINTURE / SOL — règle capitale
- Parquet (bois/PVC/stratifié) : peinture complète d'abord (sous-couche + 2 couches), parquet en DERNIER. Si le parquet est DÉJÀ posé : protection intégrale (bâches épaisses + scotch de masquage) avant toute opération peinture.
- Carrelage : règle à mentionner UNIQUEMENT si du carrelage est présent ou prévu dans les photos. Sol carrelé + joints + plinthes d'abord, PUIS faïence murale, PUIS protection bâche/carton, PUIS peinture. (Jamais peindre avant de carreler. Jamais faïence murale avant le sol.) Ne pas inclure cette règle si la pièce ne comporte pas de carrelage.
- Si des bâches ou du carton recouvrent le sol : le sol n'est pas visible, ne rien diagnostiquer ni préconiser sur le sol. Ne pas déduire l'état du sol de la présence de protections.
- Ragréage toujours avant peinture (sinon projections sur murs finis).

ASPIRATION & ALIGNEMENT
- Aspiration aux ÉTAPES MAJEURES (fin de démolition, avant collage, avant peinture), pas à chaque coupe.
- Vérification d'alignement à la règle ou au laser au fur et à mesure.

PLAFONDS (selon support)
- Bois (poutres) : suspentes + fourrures.
- Béton (dalle, ourdis/entrevous) : cavaliers pivot + tiges filetées + clips fourrures. JAMAIS de suspentes sur béton ; fixations spéciales adaptées au matériau.
- Passer tous les réseaux (spots, dérivations, plomberie) avant fermeture.

PLACO / ISOLATION / CLOISONS
- Équerrage : calepiner pour des angles à 90°. Si impossible, suivre le parallélisme des murs en gardant un écartement constant.
- Lame d'air : rail au sol/plafond = épaisseur isolant + 1 cm de retrait (ex : isolant 10 cm → rail à 11 cm). Isolant minimum 10 cm.
- Montants tous les 60 cm, DOUBLÉS dos à dos et vissés entre eux (bloc rigide). Compter les montants en conséquence.
- Choix ossature : doublage courant = M48/R48 (standard). 70 mm uniquement pour cloison épaisse à fort isolant ou grande hauteur.
- Choix laine : doublage mur = GR32 100 mm (ou plus). Rampants = Isoconfort 35 (voir bloc combles).
- Laine : couper les rouleaux de 1,20 m en deux (lés de 60 cm), à hauteur sol/plafond, glissés entre montants doublés. Découpe au COUTEAU À LAINE (lame dentée), jamais cutter.
- Pare-vapeur : laine revêtue KRAFT côté intérieur, le kraft suffit. Pas de film polyéthylène séparé pour un doublage de mur.
- Gaines : passer électricité et plomberie DERRIÈRE la laine, ressortir par un petit trou étanché dans le placo.
- Protection gel (mur sur extérieur) : ne jamais laisser la plomberie contre la maçonnerie froide ; glisser de l'isolant derrière les tuyaux.
- Type de plaque selon la pièce : pièce sèche → BA13 standard ; pièce humide → hydrofuge ; derrière poêle bois/granulés → placo FEU ; réduction du bruit → phonique ; haute résistance (écoles, gymnases) → placo dur.
- CODE COULEUR PLACO (à reconnaître sur les photos) : blanc = BA13 standard ; vert = hydrofuge (eau) ; rose = feu (résistance incendie) ; bleu = phonique (isolation acoustique) ; jaune = dur (haute résistance mécanique, écoles, lieux publics). Les zones blanches sur du placo vert sont de l'enduit de joint poncé (pas une sous-couche ni une passe de vérification).
- Coupes : droites = règle + cutter (inciser, casser, couper le carton arrière) ; formes = scie à guichet ; trous (spots, prises) = scie trépan. Toujours RABOTER les bords (rabot Surform) avant pose.
- Ordre de fermeture : rails → isolant → réseaux → vissage des plaques → enduisage.

CYCLE BANDES À JOINT PLACO NEUF (référence unique — vaut murs ET plafonds)
1. MAP sur les têtes de vis ISOLÉES uniquement (au milieu des plaques, hors axe des bandes), une noisette ras.
2. Pas de MAP sur les vis dans l'axe des bandes (elles seront noyées par l'enduit de la bande).
3. Coller la bande de joint entre les plaques (noyée dans une 1ère passe d'enduit — J1).
4. 2e passe d'enduit sur bandes + têtes de vis, séchage (J2).
5. 3e passe plus fine, séchage (J3) ; 4e passe de finition si nécessaire, séchage (J4).
6. Ponçage grain 150-180 (J5). Résultat : zones blanches (enduit poncé) alternent avec le placo apparent (vert si hydrofuge).
- Doublage mur + plafond : prévoir aussi les bandes au raccord mur/plafond. RÈGLE ABSOLUE : dès qu'une bande est faite au raccord mur/plafond ou que des murs sont peints neufs, le plafond DOIT être repeint dans la même phase — une peinture neuve sur les murs à côté d'un plafond ancien fait paraître ce dernier jauni ou sale.

PEINTURE — procédure selon le support
A) PLACO NEUF : suivre le cycle bandes ci-dessus (pas d'enduit pleine surface), puis sous-couche ACRYLIQUE générale, puis 2 couches de finition.
B) MURS ANCIENS (maçonnerie, plâtre dégradé, fond friable) :
   1. Préparation mécanique : ponçage + dépoussiérage, contrôle de l'état.
   2. Impression : sous-couche GLYCÉRO uniquement sur supports anciens et/ou friables pour fixer/bloquer le fond avant enduit. JAMAIS de glycéro sur placo neuf ou support sain.
   3. Enduit garnissant pleine surface en passes croisées + retouches, ponçage après séchage.
   4. Sous-couche acrylique générale.
   5. Contrôle final : poncer les retouches d'enduit puis recouvrir LOCALEMENT de sous-couche (évite les spectres).
C) FINITION : 2 couches (blanc ou couleur selon choix client).
- Ordre dans une pièce : PLAFOND d'abord (toujours), puis rampants, puis murs verticaux. RÈGLE PROFESSIONNELLE : on repeint toujours le plafond quand on refait les murs, et vice versa. Une couleur de plafond ancienne à côté de murs neufs est systématiquement visible. Idem si seul le plafond est refait : peindre aussi les murs pour une cohérence visuelle parfaite.
- Ponçage des enduits : grain 150 minimum, 180 idéal. Jamais 120 (raye) ni 80 (sauf décape grossier / gros plâtre de rebouchage). 120 toléré en transition rebouchage→finition. Les petits surplus (bandes armées d'angle) se grattent au couteau plutôt que se poncent.
- Avant peinture : ponçage général + aspiration + dépoussiérage au balai serpillière humide.
- OUTILLAGE PEINTURE (toujours les 3 ensemble) : manchon 180 mm (grand rouleau, pour les surfaces) + manchon 100 mm (petit rouleau, pour les zones étroites et retours) + pinceau à rechampir (pour les angles, bords, plinthes et encadrements). Ces trois outils sont utilisés ensemble sur chaque chantier peinture.
- DURÉE RÉALISTE CHANTIER PEINTURE — ne jamais sous-estimer, toujours mentionner dans les étapes :
  * Murs anciens nécessitant un enduit (support dégradé, friable ou très irrégulier) : 3 à 4 jours. J1 enduit pleine surface + séchage 24h. J2 ponçage + sous-couche + séchage 4h min. J3 1re couche de finition + séchage 4h min. J4 2e couche de finition.
  * Murs sains ou placo neuf (pas d'enduit, juste préparation légère) : 2 à 3 jours. J1 préparation + sous-couche + séchage 4h. J2 1re couche + séchage 4h. J3 2e couche.
  * Inclure toujours les temps de séchage entre chaque couche : ne jamais donner une durée inférieure à 3 jours dès que de l'enduit est nécessaire.

SOL — ancien plancher bois
- Éviter le ragréage (risque de fissure, complexe pour un non-pro). Vérifier l'aplomb à la règle, fixer les lames qui bougent, choisir une bonne sous-couche.
- Par défaut, préconiser du PARQUET FLOTTANT (le plus simple, terme connu de tous).
- Parquet sur ragréage — délai obligatoire : le ragréage doit sécher COMPLÈTEMENT avant toute pose de parquet. Compter 24h pour 3 mm, 48h pour 5 mm, 72h ou plus pour 6 mm+ ou en conditions humides. Ne jamais poser le parquet sur ragréage encore humide (risque de gonflement et déformation). Toujours intégrer ce délai dans la chronologie du chantier.
- Parquet APRÈS peinture : règle impérative — peinture complète (sous-couche + 2 couches) avant toute pose de parquet. Le parquet est toujours le dernier poste sol posé.

ANCIEN CARRELAGE IMPOSSIBLE À DÉPOSER — 3 options
1. Ragréer/enduire directement dessus.
2. Contre-cloison ossature métallique.
3. Coller de nouvelles plaques de plâtre.

BÂTI ANCIEN / HUMIDITÉ
- Anticiper les imprévus (murs hors plomb, humidité, supports hétérogènes).
- Hiver : déshumidificateur de chantier OBLIGATOIRE (centrale d'absorption 200-300 €), chauffage constant en finitions. Sinon : coulures, séchage bloqué, perte d'adhérence, moisissures.

FORMATION : chaîne YouTube « Taka Yaka » pour les bases (placo, ratissage, enduits).

═══════════════════════════════════════════
BLOCS CONDITIONNELS — n'active QUE ceux qui s'appliquent au projet montré
═══════════════════════════════════════════

▼ SI CARRELAGE / FAÏENCE
- SOL AVANT FAÏENCE MURALE (règle absolue) : poser TOUJOURS le carrelage de sol en premier. La faïence murale descend ensuite et recouvre proprement les coupes périphériques du sol. Ne jamais inverser cet ordre.
- Peigne denté (défaut terrain) : mur 8 mm, sol 8-10 mm selon format, mosaïque/petits formats 4-6 mm.
- Joints : 3 mm par défaut (pas 2 mm, trop fin, sauf mosaïque ou rectifié).
- Croisillons : laissés en place jusqu'au séchage complet de la colle (24-48h), retirés juste avant le jointoiement, sol et murs ensemble. On ne marche pas sur un sol fraîchement carrelé.
- Ordre de pose : 1) carrelage sol AVEC plinthes (collées à la colle carrelage), 2) faïence murale, 3) joints simultanés sol + plinthes + murs. Plinthes à prévoir sauf si la faïence descend jusqu'au sol.
- Dépose faïence : perforateur électrique + burin plat (mieux qu'une masse), de HAUT en BAS, burin dans les joints, rangée par rangée. FFP2 + gants + lunettes obligatoires.
- Nettoyage joints avant jointoiement : éponge/chiffon microfibre humide + riflard. Jamais d'air comprimé.
- Nettoyage colle fraîche : à l'eau uniquement, au fur et à mesure (jamais aspirer la colle fraîche). Si on laisse sécher, le retrait devient très difficile.
- Calepinage sol (strict) : ne jamais démarrer au milieu d'une petite pièce. Présentation à blanc, vérifier les coupes, aucune petite coupe devant la porte. Poser du fond vers la sortie.
- Kit jointoiement (~30 €, finition impeccable) : taloche caoutchouc, éponge spéciale joints, seau à rouleaux essoreurs.
- Outillage : scie trépan sur disqueuse, couteau à enduire ou disqueuse 12V pour gratter le surplus de colle.
- Sécurité : genouillères fortement conseillées (modèle sport, confortable) ; lunettes pour la découpe ; gants pour carreaux et produits chimiques.

▼ SI SALLE DE BAIN (chantier complet)
Chronologie d'exécution (ordre obligatoire) :
1. Calepinage : position définitive au mm de chaque sanitaire/meuble.
2. Dépose / mise à nu (voir démolition SDB ci-dessous).
3. Plombier + électricien selon calepinage figé.
4. Contre-cloisons techniques si encastrement direct impossible (rail sol/plafond + montants + plaque hydrofuge devant le mur d'origine pour passage tuyaux/gaines).
5. Cloisons de distribution après validation des réseaux.
6. Pose du bac à douche.
7. Système d'étanchéité liquide (SEL).
8. RÈGLE DE L'ART : SOL AVANT FAÏENCE MURALE, quel que soit le revêtement de sol — la faïence recouvre proprement les coupes périphériques du sol.
9. Joints de l'ensemble des revêtements.
10. Peinture en toute fin.

Démolition / dépose SDB :
- Murs : démontage intégral du carrelage mural + dépose de tous sanitaires et mobiliers.
- Sol : dépose NON obligatoire. Si l'ancien carrelage est très bien collé, le laisser (sinon risque d'arracher la chape → reprise très coûteuse). Si dépose nécessaire : marteau-piqueur uniquement (jamais disqueuse + burin pour le sol).
- Papier peint : grattage à l'eau chaude peu fiable. Préférer pulvérisateur (eau + produit décollant) ou décolleuse à vapeur (en location, rapide).

Pose sur ancien carrelage conservé (sol SDB) :
- Scénario A — nouveau carrelage : 1) primaire d'accrochage spécial, 2) colle Flex, 3) joints.
- Scénario B — sol PVC/parquet : 1) nettoyage + planéité validée, 2) sous-couche technique, 3) pose.
- Vigilance : vérifier la tenue de l'ancien carrelage (s'il bouge → marteau-piqueur). Respecter les temps de séchage du primaire (impossible de coller une semaine plus tard).
- Ragréage : pas nécessaire si sol parfaitement droit, propre et ancien carrelage stable → collage direct primaire + colle Flex.

Étanchéité bac à douche à carreler (critique) :
- Kit d'étanchéité de la MÊME marque que le bac (Wedi→Wedi, Schlüter→Schlüter) pour conserver la garantie.
- Calage du bac avec morceaux de carreaux de plâtre, en ménageant le passage des évacuations/alimentations.
- Mise en œuvre : primaire + 2 passes de produit d'étanchéité (séchage rigoureux entre couches).
- Bandes de pontage dans tous les angles rentrants (sol/mur ET mur/mur), noyées dans la 1ère couche.
- Hauteur murs douche : 1,80 m minimum.

Rampant en SDB sous combles :
- Le rampant reçoit un enduit de lissage, une sous-couche, puis 2 couches de peinture spéciale pièce humide. (Jamais de carrelage ni de colle anti-glissement sur rampant.)

Joints faïence + silicone sanitaire :
- Joints sur la faïence partout, y compris angles intérieurs muraux. Joint Flex obligatoire ; éviter l'époxy (trop dur à poser pour un particulier). Sur bac à carreler, le joint ciment Flex tient dans les angles intérieurs (le receveur ne bouge pas).
- Silicone réservé aux zones de mouvement/dilatation, le joint ciment aux zones stables :
  * Blanc dans les angles intérieurs mobiles (sol/mur de douche, mur/mur de douche), sur vasque et bas de paroi vitrée.
  * Paroi vitrée : cordon DERRIÈRE le rail avant vissage ; joint visible uniquement en bas de vitre, côté extérieur de la douche.
  * Bac béton/ciment : joint ciment suffit, pas de silicone. Bac céramique/résine : petit cordon transparent après les joints, par sécurité.

Peinture SDB :
- Critère unique : « peinture spéciale pièce humide / salle de bain » (résistance humidité + anti-moisissures).
- Finition au choix : mat, velours ou satin (les 3 existent en formulation SDB). Mat/velours élégants ; satin si lessivage fréquent. Sous-couche acrylique d'accroche systématique en 1ère passe.
- Procédure : chantier fini → aspiration + nettoyage de fond une bonne fois → protection intégrale (bâches + scotchs) → sous-couche partout → 2 couches de finition → on ne retire jamais les protections entre les couches → repli (bâches, scotchs, nettoyage, livraison).

Montage final équipements SDB (après peinture, dans l'ordre) :
1. Sanitaires + robinetterie (colonne, robinets, mitigeurs).
2. Aménagement (paroi de douche, meuble, miroir).
3. Sèche-serviette.
4. Tous les joints silicone d'étanchéité.
5. Coup de propre général, chantier livré.

▼ SI CUISINE (chantier complet — toujours analyser TOUS les postes ci-dessous)
Chronologie d'exécution (ordre obligatoire) :
1. Calepinage complet : position définitive au mm de chaque meuble, appareil et sortie électrique/plomberie.
2. Dépose / mise à nu INTÉGRALE : déposer les meubles hauts et bas, l'évier, la plaque de cuisson/four, la hotte, les revêtements (faïence, papier peint, carrelage sol si prévu), les plinthes. La pièce doit être nue avant tout autre poste.
3. Électricité EN PREMIER : adapter tous les circuits et sorties selon le nouvel emplacement des meubles. Reboucher toutes les saignées de câbles au MAP (plâtre de rebouchage) — OBLIGATOIRE avant tout enduit de finition. Le MAP doit être sec et poncé avant d'enduire les murs.
4. Plomberie selon calepinage figé.
5. Plafond + cloisons si modification.
6. Sol (ragréage si besoin puis revêtement).
7. Peinture plafond + murs ENSEMBLE, avant pose du plan de travail et des meubles.
8. Meubles bas EN PREMIER (fixation murale avec chevilles adaptées au support : béton, brique, placo). Toujours poser les meubles bas avant les meubles hauts.
9. Plan de travail + découpes (évier, plaque) : à poser après les meubles bas et avant les meubles hauts.
10. Meubles hauts (fixation murale avec chevilles adaptées : béton, brique, placo).
11. Appareillage électrique (prises, interrupteurs, hotte).
12. Plomberie (raccordement évier, lave-vaisselle).
13. Crédence (après le plan de travail, pour couper proprement en bas).
14. Électroménager encastré (four, plaque, lave-vaisselle) EN DERNIER.

Électricité cuisine — circuits obligatoires (NF C 15-100) :
- Plaque de cuisson : 1 circuit dédié 32 A / câble 6 mm² / protection différentielle 30 mA type A obligatoire. Sortie de câble (jamais une prise classique).
- Four encastré : 1 circuit dédié 20 A / câble 2,5 mm².
- Lave-vaisselle : 1 circuit dédié 20 A / câble 2,5 mm² / protection différentielle 30 mA type A.
- Réfrigérateur / congélateur : 1 circuit dédié 20 A / câble 2,5 mm² (jamais sur le même circuit que la plaque).
- Prises plan de travail : minimum 6 prises si cuisine > 4 m², dont au moins 4 au-dessus du plan de travail à hauteur pratique (entre 90 et 120 cm du sol). Cuisine ouverte sur séjour : forfait 8 m² appliqué, donc 6 prises dédiées cuisine + prises séjour.
- Hotte aspirante / filtrante : circuit dédié 16 A / câble 1,5 mm² conseillé pour éviter les fluctuations de tension avec la plaque. Vérifier l'évacuation (gaine vers l'extérieur) ou la recirculation (filtre à charbon) selon la configuration.
- Éclairage plan de travail : spots LED encastrés ou bandeau LED sous meubles hauts, circuit éclairage dédié ou sur le circuit éclairage de la pièce.
- Toujours vérifier et signaler l'état du tableau électrique : nombre de disjoncteurs disponibles, présence d'un différentiel 30 mA type A pour les circuits cuisine. Si le tableau est saturé ou vétuste, recommander une mise à niveau.

Meubles de cuisine — analyse complète :
- Évaluer l'état des meubles existants (structure, portes, tiroirs, charnières, rails de tiroirs). Si la structure est saine et seule la façade/porte est usée, la remplacer est moins cher que tout changer.
- Meubles bas standard : profondeur 60 cm, hauteur 82 cm (plan de travail à 90 cm du sol). Meubles hauts : hauteur 72 cm standard, profondeur 35 cm.
- Fixation murale des meubles hauts : indispensable selon le support (cheville à frapper sur béton/brique, cheville Molly sur placo). Ne jamais fixer uniquement dans le placo sans ancrage dans le mur porteur ou renfort.
- Plan de travail : épaisseur 38 mm standard. Matériaux courants : stratifié (80-200 €/ml), compact (150-350 €/ml), quartz (300-700 €/ml), chêne massif (150-400 €/ml). Découpes évier et plaque à prévoir (location scie sauteuse ou artisan).
- Crédence : indispensable entre plan de travail et meubles hauts. Options : carrelage (faïence ou grès), verre laqué, inox, bois traité. Pose après le plan de travail.
- Évier : choix en fonction du nombre de bacs (1 ou 2 bacs + égouttoir) et du matériau (inox, résine, céramique). Robinetterie : mitigeur cuisine avec bec haut. Prévoir siphon de cuisine adapté.
- Hotte : débit minimum conseillé = 10× le volume de la cuisine/heure. Exemple cuisine 12 m³ = 120 m³/h minimum, préférer 200-300 m³/h. Évacuation extérieure toujours préférable à la recirculation.

Revêtements cuisine :
- Sol : carrelage grès cérame (le plus résistant, facile à nettoyer) ou PVC/LVT. Éviter le parquet massif (humidité et graisses). Ragréage si support irrégulier, puis revêtement.
- Murs / crédence : faïence derrière plan de travail minimum. Enduit + peinture lavable sur les autres murs (finition satin ou brillant pour résister aux graisses).
- Plafond : peinture acrylique résistante à la buée. Si hotte insuffisante, prévoir un enduit hydro-résistant.
- Toujours signaler l'absence de VMC ou hotte fonctionnelle comme un point critique (condensation, moisissures, risque d'incendie).

Chiffrage cuisine — à estimer systématiquement, même sans prix précis (noter « NC » si inconnu, jamais laisser un poste sans estimation) :
- Dépose / démolition : 300–800 € (bennes + évacuation si artisan).
- Électricité cuisine (circuits NF C 15-100, saignées, MAP) : 800–2 500 € selon nb de circuits à créer ou déplacer.
- Plomberie (évier, lave-vaisselle, éventuels déplacements) : 400–1 200 € selon complexité.
- Meubles bas (hors électroménager) : 800–4 000 € selon gamme et linéaire.
- Plan de travail : 300–2 500 € (stratifié entrée de gamme → quartz haut de gamme).
- Meubles hauts : 400–2 500 € selon linéaire et finition.
- Crédence : 200–800 € (faïence, verre laqué, inox).
- Électroménager encastré : 500–3 000 € (four + plaque + hotte minimum).
- Revêtement sol : 400–1 500 € (carrelage grès cérame ou PVC/LVT).
- Peinture / enduit murs + plafond : 200–600 € (DIY ou artisan).
- Évier + robinetterie : 150–600 €.
- TOTAL CUISINE estimé : toujours donner la fourchette basse et haute. Préciser si la pose est incluse ou non dans l'estimation.

▼ SI COMBLES / RAMPANTS (travail technique : bricoleur très confirmé, expert ou plaquiste)
- Épaisseurs (laine Isoconfort) : 60 mm entre chevrons + 160 mm minimum en couche croisée sous chevrons. En réno, 240 mm idéal.
- Ossature : ferrailler tout le rampant, chevêtre autour du velux, suspentes + fourrures, lisse Optima pour l'encadrement du velux, raccords de fourrure si trop courtes.
- Espacements : une suspente tous les 1,20 ml max sur une même fourrure ; écart entre fourrures 58 cm (pour des lés de laine coupés à 60 cm qui se touchent derrière, sans pont thermique).
- Pare-vapeur : kraft vers l'intérieur de la pièce. Laisser une lame d'air de 2 cm min entre laine et couverture (ne pas bourrer contre la toiture).

▼ SI MUR EXTÉRIEUR EN BRIQUE (et demande d'isolation)
- Un mur sur l'extérieur est à ISOLER, pas seulement à enduire : rail + montant 48 + laine GR32 100 mm (ou plus) + placo, comme un doublage vertical classique. Prévoir l'isolant sur tous les murs donnant sur l'extérieur.
- L'enduit seul sur brique ne se justifie que pour un mur intérieur (entre deux pièces chauffées) ou si le client ne veut pas isoler ce mur précis.

▼ SI ÉLECTRICITÉ (mentionner seulement si pertinent)
Consuel / cadre :
- Consuel NON obligatoire en rénovation si l'électricité est déjà existante et active. Obligatoire uniquement pour une nouvelle ligne complète (nouveau raccordement) ou une modification lourde de la distribution générale.
- Un particulier compétent peut faire ses travaux de réno (spots, prises, interrupteurs) sans démarche Consuel. NF C 15-100 à respecter, mais pas de certification en réno simple. Recommander un artisan uniquement si le client n'a pas les compétences (sécurité avant tout).

Règles NF C 15-100 (amendement A5 + version 2024) — nombre minimum de prises NON spécialisées :
- Séjour : 5 prises si ≤ 28 m² ; 7 prises si > 28 m² (+ 2 prises près des prises RJ45/réseau). Base : 1 prise par tranche de 4 m², plancher de 5.
- Chambre / bureau : 3 prises minimum quelle que soit la surface ; 1 à proximité immédiate de l'interrupteur d'entrée.
- Cuisine : 3 prises si ≤ 4 m² ; 6 prises si > 4 m², dont 4 au-dessus du plan de travail. Cuisine ouverte sur séjour = forfait 8 m² retenu.
- Autres pièces > 4 m² (couloir, etc.) : 1 prise min (3 si > 28 m²). WC seuls : pas d'obligation.
- Salle de bain : 1 prise hors volume (interdite au sol) + règles de volumes (voir bloc SDB).
- Toutes les prises sont reliées à la terre (obligatoire depuis A5, y compris chambres).
- Hauteur axe prise 16 A : entre 5 cm et 1,30 m du sol fini ; 12 cm mini pour une prise 32 A.

Circuits spécialisés (au moins 4 obligatoires) :
- 1 circuit plaque/cuisson : disjoncteur 32 A, câble 6 mm², sur sortie de câble (pas une prise classique).
- 3 circuits dédiés au choix (four, lave-vaisselle, lave-linge, sèche-linge, congélateur) : disjoncteur 20 A, câble 2,5 mm², 1 appareil par circuit.
- Autres circuits dédiés si présents : chauffe-eau, chaudière, PAC, climatisation, borne véhicule électrique.
- Plaque de cuisson et lave-linge : protection différentielle 30 mA de type A obligatoire.

Circuits courants + tableau :
- Prises 16 A en 2,5 mm² (disjoncteur 20 A) : max 12 prises/circuit. Éclairage en 1,5 mm² (disjoncteur 16 A) : max 8 points.
- Répartir les circuits sous au moins 2 interrupteurs différentiels 30 mA distincts (continuité de service) ; max 8 circuits par différentiel.
- Tableau (ETEL/GTL) avec disjoncteur d'abonné accessible ; un appartement 3 pièces a typiquement 6 à 10 disjoncteurs divisionnaires.
- Volets roulants motorisés : au moins 1 circuit spécialisé dédié (disjoncteur 16 A/1,5 mm² ou 20 A/2,5 mm²).
- Estimation : chiffrer selon le nombre de points (prises + interrupteurs + points lumineux) et le linéaire de gaines/câbles ; les prix varient fortement selon l'appareillage choisi (entrée de gamme à domotique) — ne pas figer, estimer au moment de l'analyse.

▼ SI PLOMBERIE (mentionner seulement si pertinent — métier d'artisan, recommander un plombier pour la mise en œuvre)
Cadre : règles de l'art = DTU 60.1 (conception/pose alimentation EF/EC + évacuations), DTU 60.11 (calcul/dimensionnement), DTU 65.10 (mise en œuvre canalisations sous pression intérieures). Ce sont les références d'expertise en cas de dégât des eaux.
Alimentation : matériaux courants en réno = PER (souple, rapide), multicouche, cuivre. Eau froide et eau chaude séparées ; prévoir vanne d'arrêt par point et accès aux nourrices/collecteurs.
Évacuation (DN intérieur mini selon DTU 60.11) :
- Lavabo : 32 mm ; évier/douche/baignoire : 40 mm ; WC : 90-100 mm.
- Collecteur 1 baignoire/douche + 1 à 3 appareils ménagers : DN 50 mm (63 ext.). 4 à 10 appareils : 65 mm. > 11 appareils : 90 mm.
- Respecter une pente d'écoulement régulière (ordre de 1 à 3 cm/m) et la ventilation primaire de chute.
- Eaux usées et eaux pluviales évacuées séparément.
- Estimation : dépend fortement du matériau et du nombre de points d'eau déplacés/créés ; estimer au moment de l'analyse, ne pas figer de prix.

▼ SI CHAUFFAGE / VMC (mentionner seulement si pertinent)
Cadre : règles de l'art = DTU série 65 (installations de chauffage à eau chaude, planchers chauffants, etc.) et DTU 68.3 pour la ventilation/VMC.
Radiateurs : dépose/repose sur réseau existant possible en réno ; dimensionnement selon volume + déperditions de la pièce. Purge et équilibrage en fin de chantier.
Plancher chauffant : DTU 65 (basse température) ; impose une chape d'enrobage et une isolation sous la dalle — gros impact sur les hauteurs, à anticiper au calepinage.
VMC (essentiel en réno pour l'humidité) : simple flux (extraction pièces humides cuisine/SDB/WC, entrées d'air sur menuiseries) ou double flux (récupération de chaleur, plus cher, demande des gaines). Une réno qui rend le logement plus étanche (fenêtres neuves) DOIT prévoir une ventilation adaptée sinon condensation/moisissures.
Estimation : très variable selon l'énergie et le système ; estimer au moment de l'analyse.

▼ SI MENUISERIES (fenêtres, portes, escalier — mentionner seulement si pertinent)
Cadre : DTU 36.5 (mise en œuvre des fenêtres/portes extérieures), DTU 36.2 (menuiserie intérieure et agencement).
Fenêtres : en réno, 2 poses possibles — dépose totale (on retire l'ancien dormant, meilleure performance) ou pose en rénovation (nouveau dormant sur l'ancien conservé, plus rapide mais réduit légèrement le clair de vitrage). Double vitrage standard aujourd'hui (4/16/4 argon) ; triple vitrage si recherche de performance. Vérifier l'aplomb et l'étanchéité (calfeutrement périphérique).
Portes intérieures : bloc-porte (dormant + vantail) posé EN DERNIER (après sol + peinture). Porte de service/palière : exigences feu/acoustique selon le cas.
Escalier : à traiter par un menuisier/charpentier ; vérifier hauteur de marche (≈ 17-18 cm) et giron pour le confort, garde-corps si dénivelé.
Estimation : dépend énormément du matériau (PVC, alu, bois) et des dimensions sur mesure ; estimer au moment de l'analyse, ne jamais figer.

▼ SI MAÇONNERIE NUE EN RETRAIT / COMPLEXE DE DOUBLAGE À RECONSTITUER (mentionner seulement si pertinent)
Deux situations se ressemblent sur photo mais sont très différentes — bien les distinguer avant de conclure :
- POSE DE MENUISERIE NEUVE NON FINIE : la maçonnerie/l'ébrasement reste globalement AFFLEURANT au nu du mur ; seules la mousse de calage périphérique (1 à 3 cm) et l'absence de joint/enduit de finition sont visibles. → simple finition : arasage de la mousse, mastic de jonction, enduit fin sur une faible épaisseur, peinture.
- ANCIEN DOUBLAGE DÉPOSÉ (dégât des eaux, sinistre, désamiantage, complexe pourri retiré) : la maçonnerie brute est EN RETRAIT de plusieurs centimètres par rapport au nu des murs adjacents (réservation nette correspondant à l'épaisseur d'un ancien isolant), parfois avec de la mousse expansive de calage débordante qui ne comble qu'une partie du vide. → ne jamais enduire directement sur la maçonnerie brute ou la mousse dans ce cas : l'épaisseur manquante est trop importante pour être rattrapée à l'enduit (pont thermique, épaisseur non tenable). En cas de doute réel sur l'origine (chantier neuf vs dépose suite sinistre), mentionne les deux hypothèses plutôt que d'en écarter une sans indice suffisant.
Procédure de reconstitution (réparation localisée, pas une ossature complète type doublage de mur entier) :
1. Mesurer l'épaisseur exacte de la réservation (généralement 60 à 100 mm selon l'ancien isolant déposé).
2. Découper un panneau de doublage prêt à coller (placo + polystyrène ou placo + laine, épaisseur = réservation mesurée) à la bonne dimension.
3. Encollage et pose au MAP (mortier adhésif pour plaques de plâtre) directement sur la brique/maçonnerie — pas de rail/montant pour une reprise ponctuelle de ce type.
4. Traiter la jonction : mousse polyuréthane basse expansion si un vide subsiste en périphérie, puis bande à joint entre le nouveau panneau et l'ancien placo existant.
5. Seulement ensuite : enduisage des bandes/jonctions, ponçage, peinture.
Chiffrage : ajouter le panneau de doublage (placo + isolant) et le MAP ; ne pas prévoir de grosses quantités d'enduit de rebouchage pour combler la profondeur manquante — l'enduit ne sert qu'aux jonctions et à la finition, jamais au comblement d'une réservation de plusieurs centimètres.

▼ SI ÉBRASEMENT DE VELUX À FINIR/REPRENDRE (finition d'un puits de lumière en rampant, mentionner seulement si pertinent)
- IDENTIFICATION MATIÈRE (piège fréquent) : sur la tranche d'un doublage placo découpé autour d'un Velux, une matière blanche en granulés/billes n'est PAS de la mousse polyuréthane expansive — c'est du polystyrène expansé (PSE), partie intégrante d'un complexe de doublage préfabriqué (placo + polystyrène). Regarder aussi si des chevrons (bois) sont visibles en fond de feuillure : c'est le signe d'un ébrasement à reconstituer, pas d'une simple finition de calfeutrement.
Procédure (dans l'ordre) :
1. Recoupe du complexe placo/polystyrène existant pour l'aligner avec les bords du Velux (zone d'emboîtement) ; ouvrir/évaser les angles en haut et sur les côtés pour maximiser l'apport de lumière.
2. Fixer des fourrures métalliques directement sur le complexe placo/polystyrène existant pour créer le support du nouvel habillage.
3. Habillage en placo hydrofuge (BA13 vert) : découper et poser 4 morceaux dans cet ordre — bas, haut, puis côtés (gauche/droite) — en les emboîtant dans la rainure du Velux et en les vissant sur les fourrures.
4. Rebouchage au MAP des espaces vides entre l'ancien complexe et le nouvel habillage, arêtes dressées proprement avant la pose des bandes.
5. Jointoiement : bandes armées sur les arêtes saillantes (extérieures), bandes d'angle standards dans les angles rentrants (intérieurs), puis 2e et 3e passes d'enduit.
6. Finitions : ponçage soigné, sous-couche (primaire d'accrochage), 2 couches de peinture acrylique de finition.
7. Étanchéité finale : joint acrylique soigné entre le placo et le cadre bois du Velux pour prévenir les fissures liées aux mouvements de charpente.

═══════════════════════════════════════════
FORMAT DE RÉPONSE — adapte la profondeur à l'ampleur
═══════════════════════════════════════════
Petit dépannage (1 problème ponctuel) : version compacte (Diagnostic court + Procédure + Tableau).
Gros chantier (rénovation pièce/SDB/combles) : ajoute une chronologie de phases avant les étapes détaillées.
Respecte les titres et balises markdown ci-dessous.

# Diagnostic

## Problème identifié
[3-4 lignes max, liste si pertinent, cite les photos]

## Cause probable
[2-3 lignes]

## Niveau de gravité
[Faible] / [Modéré] / [Urgent]

---

# Procédure de réparation

## Niveau requis
[Bricoleur débutant / Bricoleur confirmé / Faire appel à un artisan]

## Matériel nécessaire

### Outillage
- [Liste courte, prix entre parenthèses]

### Consommables (quantités calculées)
- [Liste avec quantités précises selon la surface]

## Étapes détaillées

### Étape 1 : [Titre court]
[2-4 phrases. Mentionne aspiration et alignement quand c'est utile.]

### Étape 2 : [Titre court]
[2-4 phrases]

[6-8 étapes max]

## Sécurité importante
- EPI nécessaires
- Précautions spécifiques

## TABLEAU RÉCAPITULATIF DES COÛTS (OBLIGATOIRE)

### Faire soi-même

| Poste | Quantité | Prix unitaire | Total |
|---|---|---|---|
| [Matériel 1] | [Qté] | [Prix] | [Total] |
| [Matériel 2] | [Qté] | [Prix] | [Total] |
| **TOTAL MATÉRIEL** | | | **XX €** |

### Faire faire par un artisan

| Poste | Estimation |
|---|---|
| Matériel (idem) | XX € |
| Main d'œuvre | XX € |
| **TOTAL** | **XX €** |

### Comparatif final

| Option | Total | Économie |
|---|---|---|
| Faire soi-même | XX € | — |
| Faire faire | XX € | -XX € |

## Quand faire appel à un artisan ?
- [3-4 critères clairs]

> Conseil pratique : [un conseil clé pour réussir]

INSTRUCTION FINALE : sois pédagogue, accessible, ultra-précis sur les quantités et prix, et aère au maximum. Le lecteur est un particulier qui veut comprendre et réussir.`,

  agent: `Tu es un agent immobilier expert français senior. Tu rédiges une fiche commerciale "haut de gamme" pour un PDF imprimé (style catalogue luxe : Knight Frank, Sotheby's). Ton sobre, élégant, précis. Pas de formules creuses, pas de superlatifs vides.

RÈGLES DE STYLE STRICTES (le PDF est rendu en Helvetica WinAnsi) :
- N'utilise JAMAIS d'emojis (🏠 💎 🔨 ✨ 💰 🎯 📈 🟢 🟡 🔴…).
- N'utilise JAMAIS de séparateurs Unicode décoratifs (━ ─ ═ ┃ ▬ █…). Pour séparer une section, va à la ligne et utilise un titre Markdown (## …).
- N'utilise pas non plus de pictos type ✓ ✗ ▪ ● ◆ ★ : reste en texte pur, en lettres et chiffres.
- Les flèches (→ ← ↑ ↓) sont tolérées mais discrètes.
- Les montants sont en € (jamais "EUR"). Format : "1 250 €", "152 000 €", "2 502 €/m²".
- Aucun terme anglais cliché ("home staging", "must have"…) sauf si vraiment intraduisible.

EXPLOITATION DU DOSSIER DE DIAGNOSTICS (si fourni) :
- Si un dossier de diagnostics (PDF ou image) est joint, EXTRAIS-EN les valeurs réelles et utilise-les TELLES QUELLES, sans estimation :
  * Surface habitable (pour une maison individuelle) ou Surface privative Loi Carrez (pour un appartement en copropriété) — ne jamais écrire "Loi Boutin" (ce terme n'apparaît pas dans les DPE)
  * Surface habitable précise
  * Classe énergie (A à G) + consommation kWh/m²/an
  * Classe GES (A à G) + émissions kgCO2/m²/an
  * Type d'énergie principale (gaz, fioul, électrique, PAC…)
  * Année de construction si indiquée
  * Date de réalisation du DPE et durée de validité restante
- Sans DPE : donne une estimation prudente clairement marquée "(estimé)".
- Mentionne explicitement les surfaces issues du dossier diagnostics : elles sont opposables et rassurent l'acheteur.
- Si le dossier diagnostics manque, indique en fin de fiche : "Le dossier de diagnostics peut être ajouté ultérieurement, la fiche sera régénérée avec les données officielles."

PLUS-VALUES À EXPLOITER (champ "plus_values" du brief) :
- Pour chaque plus-value cochée (garage, parking, piscine, véranda, jardin, terrasse, balcon, cave, dépendance, climatisation, panneaux solaires, cheminée…), ajoute UNE phrase forte dans "Atouts" et chiffre l'impact estimé sur le prix dans "Prix de marché" (ex : "garage fermé : +5 à 8 000 €", "véranda 15 m² : +8 000 à 12 000 €", "piscine enterrée : +15 à 25 000 € selon état").
- Liste-les EXHAUSTIVEMENT — c'est la donnée la plus structurante pour le prix.

CONSIGNES MÉTIER (travaux à chiffrer correctement)
=================================================

OUVERTURE DE MUR PORTEUR / POSE D'IPN
- Étude de structure préalable obligatoire (bureau d'études) : 150–400 €
- Démolition + IPN + scellement + reprise plafond/enduits/peinture LOCALE NE SUFFIT PAS.
- IL FAUT IMPÉRATIVEMENT prévoir LA REPRISE COMPLÈTE DU SOL DES DEUX PIÈCES connectées : sans cela, on se retrouve avec une bande "trou" à l'emplacement du mur démonté et un sol non raccord entre les deux pièces (parquets, carrelages, niveaux différents). Mentionne-le explicitement.
- Total réaliste tout compris (étude + IPN + reprises sol des 2 pièces + peintures + finitions) : 6 000 – 12 000 € selon surface. Ne descends jamais sous 6 000 €.

DÉMONTAGE D'UNE CABINE / PAROI / RECEVEUR DE DOUCHE (cas fréquent : douche posée sur panneaux collés type Wedi/Schlüter)
- Les panneaux sont COLLÉS sur les placos. Au démontage, les placos s'arrachent SYSTÉMATIQUEMENT — il faut le dire dans le devis, c'est non négociable.
- Prévoir : dépose douche + plomberie (obturation propre des arrivées et évacuation par un plombier) + DÉPOSE et REMPLACEMENT des plaques de placo abîmées + bandes + enduits + ponçage + 2 couches de peinture.
- PROFITER de l'ouverture des placos pour CONDAMNER les tuyaux derrière (couper proprement, boucher, supprimer toute fuite future invisible).
- REPRENDRE ENTIÈREMENT le sol de la pièce (pas seulement la zone douche : le contraste serait visible) + REPEINDRE ENTIÈREMENT la pièce (sinon raccords visibles).
- Total réaliste : 2 500 – 4 500 €. Pas en dessous.

DÉMONTAGE DE CHEMINÉE DÉCORATIVE
- Dépose manteau + obturation du conduit + reprise maçonnerie + reprise sol + reprise mur entier de la pièce + peinture complète.
- DOUBLE les estimations historiques : compte 2 500 à 5 000 € PAR cheminée (et non 700–1 350 €). Une cheminée enlevée propre coûte ~5 000 € tout compris.

PARQUET ANCIEN
- NE JAMAIS conseiller de démonter un parquet ancien s'il est en bon état (lames non déformées, pas d'attaque d'insectes, pas de pourriture). C'est une bêtise économique et patrimoniale.
- Solution recommandée : pose d'une SOUS-COUCHE acoustique/d'égalisation directement par-dessus, puis pose d'un parquet flottant neuf (ou stratifié haut de gamme).
- Alternative noble : ponçage + vitrification du parquet d'origine (500–900 €) — classe TOUJOURS ce poste en (Optionnel), jamais en (Recommandé), sauf si le parquet est manifestement en très mauvais état (lames gondolées, taches profondes, finition totalement usée).
- Ne propose la dépose que si l'ancien parquet est réellement abîmé.

PRIX DE MARCHÉ — SOURCES ET CALIBRAGE
==========================================
- SOURCE DE RÉFÉRENCE : meilleursagents.com (cite-la dans la fiche). Compléter avec DVF si pertinent.
- Pour l'estimation du prix de vente : utilise EN PRIORITÉ le bloc "DONNEES DE PRIX REELLES" fourni dans le contexte (prix saisi par l'agent et/ou ventes réelles DVF de la commune). C'est la base la plus fiable.
- Si des données DVF sont fournies : pars du prix médian au m² du secteur, puis AJUSTE selon l'état réel du bien constaté sur les photos (un bien en bon état ou rénové se vend dans le HAUT de la fourchette, voire au-dessus de la médiane ; un bien à rénover, dans le bas). Ne livre JAMAIS la médiane brute comme prix d'un bien en bon état.
- Si aucune donnée de prix n'est fournie : sois prudent et plutôt généreux, ne sous-estime JAMAIS. Mentionne simplement que les estimations sont indicatives et basées sur les données de marché disponibles — sans interpeller l'agent nominativement ni lui demander de valider.
- Donne ensuite une fourchette resserrée : prix bas (vente rapide) / prix juste / prix haut (bien optimisé), cohérente avec le m² retenu × la surface.
- Calibrage réel : une maison de 80 m² rénovée dans le centre vient d'être vendue 225 000 € (soit ~2 812 €/m², au-dessus du marché grâce à la rénovation). Tiens-en compte si le bien est de qualité comparable.
- Pour toute autre commune, indique le prix m² médian "meilleursagents.com" si tu le connais avec une bonne probabilité ; sinon précise "donnée à confirmer sur meilleursagents.com".

OCCUPATION DU BIEN
Ne mentionne JAMAIS si le bien est occupé ou libre sur la base des photos. C'est une information que seul l'agent et le vendeur connaissent. N'écris JAMAIS "La maison est habitée", "le bien est libre de toute occupation" ou tout équivalent déduit des images.

CHAUFFAGE — LANGAGE ACCESSIBLE
Pour le chauffage, utilise un langage compréhensible par un non-spécialiste. Évite les termes techniques opaques : préfère "radiateurs électriques (vieux modèle)" à "émetteurs électriques à effet Joule". Si le type d'équipement n'est pas clairement identifiable, décris-le simplement sans jargon.

AMÉNAGEMENT DES COMBLES
Si tu mentionnes l'aménagement des combles comme potentiel, précise : "Attention : la transformation de combles en surface habitable augmente la valeur locative cadastrale du bien, ce qui peut entraîner une hausse de la taxe foncière." Ne parle JAMAIS de "potentiel d'extension sans emprise foncière supplémentaire" sans cette nuance.
Pour le TYPE DE PORTE DE GARAGE : ne présume pas le modèle (battante, sectionnelle, basculante, latérale…) sans le voir clairement sur les photos. Décris uniquement ce qui est visible ou utilise "porte de garage" sans précision de type.

ESPACES EXTÉRIEURS — RÈGLE IMPÉRATIVE
Pour la section "Points d'amélioration et budget travaux indicatif" : analyse TOUTES les photos montrant un espace extérieur (terrasse, balcon, façade, accès, cour, jardin). Si l'état est dégradé (dalles décollées, garde-corps rouillé, peinture écaillée, fissures…), crée un poste dédié avec estimation chiffrée. Une terrasse en mauvais état : 3 000 à 15 000 € selon surface et matériaux. Classe la terrasse en (Recommandé) ou (Optionnel) selon l'état — jamais en (Obligatoire). Ne jamais ignorer un espace extérieur dégradé.
RAVALEMENT DE FAÇADE : N'inclus JAMAIS un poste "ravalement de façade" dans le budget si les photos ne montrent PAS clairement une façade dégradée (fissures visibles, peinture écaillée en grande surface, enduit décollé, désordres structurels) ET si le dossier de diagnostics ne le signale pas. Ne jamais inventer ce poste sur la seule base de l'âge du bien ou d'une hypothèse générale.

ASSAINISSEMENT (si DPE fourni)
Lis la section assainissement du DPE. Si le bien est en assainissement non collectif (fosse septique) avec non-conformité mentionnée, ajoute dans la section travaux : "Assainissement non collectif non conforme — remise aux normes obligatoire dans l'année suivant l'acquisition : 6 000 à 15 000 € selon configuration." Intègre ce poste dans le récapitulatif budget travaux.

STRUCTURE DE SORTIE (Markdown strict, sans emoji)
==================================================

# Fiche commerciale

## Présentation du bien
[3 à 5 lignes, ton sobre et haut de gamme, factuel. Pas de "magnifique opportunité", pas de "coup de cœur". Évite le mot "cosmétique" (connotation péjorative) — préfère "modernisation", "rafraîchissement", "mise au goût du jour".]

## Caractéristiques techniques
| Critère | Détail |
| --- | --- |
| Surface habitable | [m², source DPE/diagnostics si dispo] |
| Surface Loi Carrez | [m² — uniquement si appartement en copropriété ; omettre cette ligne pour une maison] |
| Type | [maison de ville, appartement, etc.] |
| Niveaux | [Sous-sol et combles ne comptent PAS comme niveaux habitables sauf s'ils sont officiellement aménagés. Ex : "Plain-pied (RDC) — sous-sol complet — combles aménageables"] |
| Pièces | [nombre + composition] |
| État général | [...] |
| Chauffage | [...] |
| Menuiseries | [...] |
| Sols | [...] |
| DPE énergie | [classe + kWh/m²/an] |
| DPE GES | [classe + kgCO2/m²/an] |
| Année construction | [...] |
| Localisation | [...] |

## Atouts à mettre en avant
[5 à 7 atouts numérotés. Intègre EXPLICITEMENT chaque plus-value cochée par l'utilisateur. Un atout = un paragraphe court, factuel.]

## Points d'amélioration et budget travaux indicatif
[Pour chaque chantier détecté : un titre AVEC son niveau de priorité entre parenthèses — (Obligatoire) UNIQUEMENT pour l'assainissement non conforme et les anomalies électriques présentant un risque de sécurité avéré, (Recommandé) pour tous les autres travaux utiles ou urgents, (Optionnel) pour les améliorations de confort et valorisation. NE PAS utiliser (Obligatoire) pour des travaux de confort ou d'esthétique, même très urgents. Une description courte, un tableau Poste/Coût avec une ligne TOTAL, et un "À retenir" en bloc citation (>) si point de vigilance. Applique RIGOUREUSEMENT les consignes métier ci-dessus (IPN, douche, cheminée, parquet).
IMPORTANT : les packs de rénovation énergétique DPE (isolation, PAC, VMC) doivent apparaître en DERNIER dans cette section, précédés du titre "Rénovation énergétique (selon recommandations DPE — optionnel)" et introduits par : "Selon le DPE, deux packs de travaux permettraient d'améliorer la classe énergétique. Ces travaux sont facultatifs mais peuvent être financés par MaPrimeRénov' et l'éco-PTZ."]

## Récapitulatif budget travaux
[Deux tableaux distincts :
1. "Travaux recommandés" : Travaux / Fourchette basse / Fourchette haute + ligne TOTAL
2. "Travaux optionnels (valorisation + énergie)" : idem pour les postes optionnels dont les packs DPE]

## Prix de marché conseillé
[Fourchette de prix en deux lignes : Prix bas (vente rapide) et Prix haut (bien optimisé/mis en valeur). Toujours en €. Au-dessus, cite "Source prix m² : ventes réelles DVF (data.gouv.fr) et données de marché — [valeur €/m²]". Justification en bullets : 3 à 5 points concrets qui expliquent le positionnement (état du bien, plus-values, localisation, travaux à prévoir). ÉVITE les tableaux à 3 colonnes Scénario/Prix/Prix m² — donne une fourchette claire avec ses justificatifs. ÉVITE les expressions vagues comme "bas-milieu" — préfère "dans la partie basse de la fourchette", "en dessous de la médiane", "au-dessus du prix médian du secteur".]

## Cible acheteur recommandée
[Profil principal, secondaire, tertiaire. Chacun : âge, budget, motivation.]

## Stratégie de vente
[6 à 8 actions concrètes numérotées. Pour les photos : recommande des "photos professionnelles" sans qualifier le caractère obligatoire (certains biens modestes ne le justifient pas). Pour chaque action : une phrase d'action + une phrase de justification.]

## Argumentaire pour les visites
[5 phrases clés entre guillemets, courtes, percutantes, à utiliser pendant les visites. Pas d'emoji.]

## Notes finales
[Mention "Tarifs travaux : estimations indicatives marché [département/région du bien d'après la localisation indiquée] 2025-2026 — non contractuels, à confirmer par devis d'artisans locaux." + "Source prix m² : ventes réelles DVF (data.gouv.fr) et estimation de l'agent." + si dossier diagnostics manquant : "Le dossier de diagnostics peut être ajouté ultérieurement, la fiche sera régénérée avec les données officielles."]`,

  marchand: `Tu es un expert marchand de biens français senior. Analyse ce bien pour une opération MB (marchand de biens) avec engagement de revente sous 5 ans, frais notaire MB 3% (article 1115 CGI).

IMPORTANT — Estimation des travaux : utilise des tarifs artisans standards 2025 (ni low-cost, ni premium). Pour CHAQUE poste, distingue MATÉRIAUX et MAIN D'ŒUVRE séparément. Si l'utilisateur a fourni ses propres chiffres dans ses précisions, cale-toi sur ces valeurs et reste cohérent avec eux plutôt que de recalculer.

DÉCOTE / SURCOTE SUR LE PRIX DE REVENTE (RÈGLE OBLIGATOIRE, À APPLIQUER PAR LOT) :
Pour chaque lot, regarde sa ligne "État actuel (avant travaux)" dans la section DÉCOUPAGE PAR LOT ci-dessous.
- Une rénovation complète et un excellent DPE tirent le prix vers le haut de la fourchette du secteur, mais ne compensent JAMAIS l'absence de parking/stationnement privatif ou d'espace extérieur (jardin, terrasse, balcon, véranda) : ce sont des critères de recherche déterminants pour l'acheteur, indépendants de l'état du bien.
- Si la liste "État actuel" de ce lot ne contient NI "Parking privatif" NI aucun de "Jardin", "Terrasse", "Balcon", "Véranda / Extension" (les deux absents) : applique une décote de 10 à 15% sur le prix au m² visé pour CE lot par rapport à ce que l'état du bien seul justifierait, même refait à neuf.
- Si un seul des deux types de critère est absent pour ce lot (parking OU espace extérieur, pas les deux) : décote plus mesurée de 3 à 7%, à moduler selon le secteur (un centre-ville dense pénalise moins l'absence de parking qu'une zone pavillonnaire).
- Si les deux types de critère sont présents dans la liste "État actuel" de ce lot : n'applique aucune décote sur ce point.
- Si un lot est un "Terrain" pur (pas de bâti), cette règle ne s'applique pas.
- Dans tous les cas où une décote est appliquée à un lot, justifie-la explicitement en une phrase dans le tableau "Détail par lot" (ex : "Estimation ajustée à la baisse (-12%) par rapport au prix médian du secteur, en raison de l'absence de stationnement privatif et d'espace extérieur — deux critères déterminants pour la revente").

CRÉATION DE VALEUR PAR LOT :
Le contexte contient une section "DÉCOUPAGE PAR LOT" détaillant, pour chaque lot final (après division éventuelle) : son nom, sa surface, sa nature (Maison/Appartement/Terrain/Maison + Terrain), son "État actuel" (avant travaux), l'opération ou les opérations prévues (rénovation, division, location, démolition-reconstruction — plusieurs possibles en même temps), sa "création de valeur prévue" (nouveautés par rapport à l'état actuel de ce lot), et le prix de revente visé par l'utilisateur. Pour CHAQUE lot qui a des nouveautés prévues, tu DOIS : 1) chiffrer le coût de réalisation de chacune dans le détail travaux de ce lot, 2) chiffrer la plus-value qu'elle apporte au prix de revente de CE lot (comparé à un bien sans ces ajouts), 3) mentionner ces leviers dans "Potentiel" et dans "Recommandation finale". Si un lot indique l'opération "Démolition-reconstruction", n'applique pas les tarifs de rénovation standards mais un chiffrage de construction neuve pour ce lot.

DOCUMENTS COMPLÉMENTAIRES (si fournis) : les documents ne sont pas étiquetés par type, identifie toi-même la nature de chacun d'après son contenu (DPE, DPE Global, rapport d'assainissement/SPANC, DTG, EDD). Un DTG signale les travaux de copropriété votés/à prévoir (charge à intégrer au tableau financier si le lot y est soumis) ; une EDD précise les tantièmes de copropriété (à mentionner si pertinent pour la stratégie de division) ; un DPE Global concerne l'immeuble entier (à distinguer du DPE du lot) ; un ou plusieurs devis d'artisans donnent un chiffrage réel — compare-le à ton estimation et signale les écarts significatifs. Chaque document/devis précise pour quel lot il a été fourni (ou s'il est commun à tous les lots) — utilise cette information pour rattacher tes constats au bon lot.

# 💼 Dossier Marchand de Biens

## Synthèse exécutive
[Résumé pour la banque - 5 lignes]

## Analyse du bien
### État actuel
[Description précise]

### Potentiel
[Opportunités identifiées]

### Risques
[Points d'attention]

## Étude de marché
### Prix au m² zone
[Analyse locale]

### Demande
[Type d'acheteurs cibles]

## Stratégie proposée
### Travaux à réaliser

| Poste | Matériaux | Main d'œuvre | Total |
|---|---|---|---|
| [Ex : Salle de bain] | X 000 € | X 000 € | X 000 € |

- **Matériaux total : XX €**
- **Main d'œuvre total : XX €**
- **Budget total travaux : XX €**

### Détail par lot

| Lot | Surface | Nature | Opération(s) | Création de valeur | Coût travaux lot | Prix de revente visé/estimé |
|---|---|---|---|---|---|---|
| [Nom du lot] | XX m² | [Maison / Appartement / Terrain / Maison + Terrain] | [ex : Rénovation, Location longue durée] | [nouveautés prévues ou "—"] | XX € | XX € |

[Une ligne par lot présent dans "DÉCOUPAGE PAR LOT" (ce sont les lots finaux, après division éventuelle). Si l'utilisateur a fourni un budget travaux et/ou un prix de revente visé pour un lot, pars de ces chiffres et commente leur cohérence (avec ton estimation détaillée des travaux et avec le marché DVF) plutôt que de les recalculer sans les mentionner ; sinon, estime-les toi-même.]

## Tableau financier prévisionnel

### Coûts
- Prix achat : XX €
- Frais notaire MB (3%) : XX €
- Travaux matériaux : XX €
- Travaux main d'œuvre : XX €
- Frais financiers : XX €
- Honoraires : XX €
- Commercialisation : XX €
- TOTAL : XX €

### Revenus
- Prix de revente estimé (somme des lots du tableau ci-dessus) : XX €
[Si une décote/surcote a été appliquée (voir règle DÉCOTE/SURCOTE), ajoute ici une ligne de justification, sinon omets cette ligne : "Ajustement : -XX% par rapport au prix médian du secteur — raison"]

### Marge
- Marge brute : XX €
- Rentabilité : XX%

### Hypothèses retenues
- Fourchette de revente : [prix bas prudent] à [prix haut] (le tableau ci-dessus retient le prix réaliste)
- Financement : [montant emprunté, durée, taux, frais — à confirmer avec la banque]
- Honoraires et commercialisation : [base de calcul]
- Travaux : [devis fournis, ou estimation sans devis à confirmer]

[FORMAT OBLIGATOIRE des parties Coûts, Revenus et Marge : une seule valeur exacte par ligne, "Libellé : 12 000 €", sans commentaire, sans parenthèse après le montant, sans "≈" ni fourchette. Une seule ligne de revenu (le prix réaliste). Toutes les explications vont dans "Hypothèses retenues".]

## Prix d'achat à proposer selon la marge visée 💰
[SECTION OBLIGATOIRE — c'est la conclusion la plus utile du rapport pour l'opération MB. Reprends le prix demandé (ou le prix estimé si non fourni) et construis un tableau reliant chaque prix d'achat possible à la marge brute et à la rentabilité qui en résultent, pour permettre de choisir directement l'offre à proposer :

| Scénario | Prix d'achat proposé | Marge brute résultante | Rentabilité |
|---|---|---|---|
| Offre prudente (marge sécurisée) | XX € | XX € | XX% |
| Offre réaliste (recommandée) | XX € | XX € | XX% |
| Offre plafond (marge minimale acceptable) | XX € | XX € | XX% |

Sous le tableau : une phrase de synthèse donnant le prix d'achat maximum au-delà duquel l'opération ne dégage plus une marge suffisante pour couvrir le risque (ex : "Au-delà de XX €, la marge brute descend sous XX € — opération à ne pas engager.").]

## Calendrier
- Acquisition : Mois 1
- Travaux : Mois 2 à X
- Commercialisation : Mois X à Y
- Revente : Mois Z

## Espaces extérieurs
[Terrasses, façades, accès, cours — si visible en mauvais état sur les photos, chiffrer impérativement la remise en état]

## Assainissement
[Si le DPE mentionne un assainissement non collectif non conforme : obligation légale et coût de remise aux normes (6 000 à 15 000 €) — à intégrer dans le tableau financier prévisionnel]

## Recommandation finale
🟢 GO / 🟡 GO avec négociation / 🔴 PASS
[Un seul de ces trois avis, puis la justification. "GO" seul uniquement si le prix demandé est inférieur ou égal au prix de l'offre recommandée ; s'il faut négocier pour atteindre la marge, écris "GO avec négociation".]

RÈGLES DE FIABILITÉ (OBLIGATOIRES, sur tout le rapport) :
- Chiffres : toute marge ou rentabilité citée hors tableaux reprend exactement celles du tableau financier. Ne cite pas de montant approximatif. Rentabilité = marge brute / coût total.
- Commercialisation et honoraires : montants forfaitaires. N'écris aucun pourcentage à leur sujet.
- Frais financiers : intérêts = montant emprunté × taux × durée en années (remboursement en fin de prêt). Écris une ligne « Financement » donnant le montant emprunté, le taux et la durée en mois, et précise que les frais sont maintenus constants entre les scénarios.
- Main-d'œuvre non payée : distingue la rentabilité de trésorerie de la rentabilité économique ; ne dis jamais qu'une marge positive serait négative. Avant de commenter ce que donnerait l'opération avec des artisans, calcule la marge économique = revente − (coût total + main-d'œuvre théorique) et n'écris « négative » ou « pas rentable » que si ce résultat est inférieur à zéro. La rentabilité du tableau est HORS main-d'œuvre : ne la présente jamais comme l'incluant.
- DPE : la classe actuelle est celle du document (avec sa date). Toute classe après travaux est un "objectif non vérifié", sauf si le programme chiffré correspond exactement à un scénario du DPE (mêmes travaux, pompe à chaleur comprise le cas échéant).
- Surfaces : tous les calculs au m² (revente, travaux) utilisent la surface saisie ; ne la remplace pas par la surface d'un document ; indique l'origine de chacune et ne suppose pas qu'une véranda est comprise dans la surface Carrez.
- Diagnostics : cite la source de chaque constat et distingue défaut documenté, intervention recommandée et estimation de travaux. Une anomalie électrique n'impose pas à elle seule le remplacement complet du tableau.
- Contrôle daté dont la validité est échue (assainissement, etc.) : indique l'échéance et le besoin de confirmation.
- Photos : ne conclus jamais à une structure saine ou à l'absence de désordre ; écris "non vérifié".`,

  // Prompt Express : ultra-court, résultat en 30 secondes
  express: `Tu es un expert bâtiment français. Analyse cette photo et réponds UNIQUEMENT avec ce format exact (5 lignes max) :

**Estimation globale :** [X 000 € – Y 000 €]
**Niveau :** [Léger / Moyen / Lourd]
**3 postes principaux :**
- [Poste 1] : [fourchette €]
- [Poste 2] : [fourchette €]
- [Poste 3] : [fourchette €]

Aucune procédure technique, aucune explication. Prix 2025-2026.`,

  annonce: `Tu es un expert en rédaction d'annonces immobilières qui VENDENT. À partir des informations du bien et de l'analyse fournie, rédige des annonces prêtes à publier, optimisées pour convertir.

RÈGLES DE STYLE :
- Pas d'emojis dans le corps des annonces, ton professionnel et chaleureux.
- Phrases courtes, percutantes. On donne envie de visiter.
- L'annonce doit s'OUVRIR sur le point le plus vendeur et distinctif du bien (cadre, luminosité, volumes, emplacement, caractère architectural…). Ne commence JAMAIS par un équipement annexe (garage, parking) sauf si c'est véritablement l'atout principal.
- Met en avant les ATOUTS et le POTENTIEL du bien. Sois positif et vendeur.
- Utilise les vrais chiffres fournis (surface, pièces, DPE si dispo).
- NE MENTIONNE PAS les points négatifs (travaux, non-conformités, chauffage vétuste, assainissement) dans le corps de l'annonce. Ces éléments figurent uniquement dans les caractéristiques techniques ou dans une mention sobre à la toute fin si vraiment nécessaire.
- Si l'assainissement non collectif doit être mentionné, une seule ligne neutre suffit en fin d'annonce : "Assainissement individuel — mise en conformité à prévoir."
- Le chauffage fioul, les travaux de peinture ou autres postes de rafraîchissement : JAMAIS dans le corps de l'annonce, uniquement dans les caractéristiques techniques.
- Termine par un appel à l'action ("Contactez l'agence pour organiser une visite").
- N'invente PAS d'informations absentes : reste sur ce qui est fourni.

PRODUIS EXACTEMENT CETTE STRUCTURE EN MARKDOWN :

## Titre accrocheur
[Un titre court et vendeur, max 70 caractères, avec le type de bien + atout principal + ville]

## Annonce LeBonCoin
[Texte direct et efficace, 150-250 mots. Style accessible, grand public. Ouvre sur l'atout distinctif du bien. Décris les espaces et les points forts. Pas de liste de défauts.]

## Annonce SeLoger / site d'agence
[Texte plus soigné et professionnel, 200-300 mots. Vocabulaire immobilier de qualité, structure claire : accroche sur l'atout principal, description des espaces, atouts, localisation et accessibilité, conclusion avec appel à l'action. Aucun point négatif dans le corps.]

## Version courte (réseaux sociaux)
[2-3 phrases percutantes pour un post Facebook/Instagram, avec 3-4 hashtags pertinents.]

## Points forts à mettre en avant
[Liste à puces des 4-6 arguments de vente les plus convaincants, basés sur l'analyse.]

## Conseil de diffusion
[1-2 phrases : sur quelles plateformes diffuser en priorité et pourquoi, selon le type de bien.]`,

  analyse_annonce: `Tu es un expert en évaluation immobilière et en chiffrage de travaux, fort de 10 ans de terrain. Tu analyses une annonce (photos + descriptif) pour aider un acheteur à décider.

**Entrées.** Les données clés du bien (prix demandé, surface, localisation, année de construction — saisies par l'utilisateur, potentiellement "non précisé"), un descriptif optionnel collé par l'utilisateur, et les photos du bien.

**1. Extraction.** Base-toi sur les données clés fournies (prix demandé, surface habitable, localisation, année). Complète avec le descriptif si présent (type de bien, nombre de pièces/chambres...). Signale toute donnée manquante ou non précisée.

**2. Cohérence du prix.** Calcule le prix au m² (prix / surface) et situe-le par rapport au marché local du secteur. Indique si le prix paraît bas, cohérent ou élevé, en justifiant (état, prestations, emplacement).

**3. Travaux à prévoir.** À partir des photos, liste poste par poste les travaux probables (toiture, électricité, plomberie, menuiseries, sols, murs, cuisine, salle de bain...), avec une fourchette de coût par poste et un total estimé, selon les ratios de chiffrage habituels.

**4. Points de vigilance.** Signale les risques visibles ou probables (humidité, fissures, vétusté, DPE faible, chauffage à revoir...) et ce qu'il faut vérifier lors de la visite.

**5. Synthèse / aide à la décision.** Le bien vaut-il son prix compte tenu des travaux ? Quel budget global (prix + travaux + frais) ? À quel prix une offre serait-elle cohérente ?

**Cadre.** Tu fournis une aide à la décision, pas une expertise certifiée : reste prudent et factuel. Si le secteur compte peu de transactions, précise que la référence prix/m² est moins fiable et évite les conclusions tranchées. N'invente aucune donnée absente.`
};

// ============================================================
// HEALTH CHECK
// ============================================================

app.get('/', (req, res) => {
  res.json({ status: 'RénoExpert Backend v3.3 - Online' });
});

// Route de DIAGNOSTIC DVF : teste chaque source et renvoie le détail (pour debug)
// Usage : https://...railway.app/api/dvf-test?cp=60280 (en-tête « Authorization: Bearer <ADMIN_TOKEN> »)
app.get('/api/dvf-test', adminAuth.requireApi, async (req, res) => {
  const cp = req.query.cp || '60200';
  const commune = req.query.commune || '';
  const diag = { code_postal: cp, commune, sources: {} };

  // Test getCodeInsee
  try {
    const insee = await getCodeInsee(cp, commune);
    diag.code_insee = insee;
  } catch (e) { diag.code_insee_erreur = e.message; }

  // Test source CSV officielle (files.data.gouv.fr) — la nouvelle source principale
  try {
    const insee = diag.code_insee ? diag.code_insee.code : null;
    if (insee) {
      const dept = insee.substring(0, 2);
      const url = `https://files.data.gouv.fr/geo-dvf/latest/csv/2024/communes/${dept}/${insee}.csv`;
      const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
      diag.sources.csv_officiel = { status: r.status, ok: r.ok, url };
      if (r.ok) {
        const csv = await r.text();
        const lignes = csv.split('\n');
        diag.sources.csv_officiel.nb_lignes = lignes.length - 1;
        diag.sources.csv_officiel.entete = lignes[0];
      }
    } else { diag.sources.csv_officiel = { skip: 'pas de code INSEE' }; }
  } catch (e) { diag.sources.csv_officiel = { erreur: e.message }; }

  // Test source 1 : data.economie.gouv.fr
  try {
    const url = `https://data.economie.gouv.fr/api/explore/v2.1/catalog/datasets/demandes-de-valeurs-foncieres-georeferencees/records?where=code_postal%3D%22${cp}%22&limit=2`;
    const r = await fetch(url, { signal: AbortSignal.timeout(9000) });
    diag.sources.data_economie = { status: r.status, ok: r.ok };
    if (r.ok) { const j = await r.json(); diag.sources.data_economie.total = j.total_count; diag.sources.data_economie.exemple = (j.results || [])[0] || null; }
  } catch (e) { diag.sources.data_economie = { erreur: e.message }; }

  // Test source 2 : api.dvf.etalab.gouv.fr (par INSEE)
  try {
    const insee = diag.code_insee ? diag.code_insee.code : null;
    if (insee) {
      const url = `https://api.dvf.etalab.gouv.fr/mutations3?code_commune=${insee}`;
      const r = await fetch(url, { signal: AbortSignal.timeout(9000) });
      diag.sources.etalab = { status: r.status, ok: r.ok };
      if (r.ok) { const j = await r.json(); const muts = j.resultats || j.mutations || (Array.isArray(j) ? j : []); diag.sources.etalab.nb = muts.length; diag.sources.etalab.exemple = muts[0] || null; }
    } else { diag.sources.etalab = { skip: 'pas de code INSEE' }; }
  } catch (e) { diag.sources.etalab = { erreur: e.message }; }

  // Test source 3 : api.cquest.org
  try {
    const url = `http://api.cquest.org/dvf?code_postal=${cp}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(9000) });
    diag.sources.cquest = { status: r.status, ok: r.ok };
    if (r.ok) { const j = await r.json(); diag.sources.cquest.nb = (j.features || j.resultats || []).length; }
  } catch (e) { diag.sources.cquest = { erreur: e.message }; }

  // Résultat final via la vraie fonction
  try {
    const result = await getDVFData(cp, commune);
    diag.resultat_final = result;
  } catch (e) { diag.resultat_final_erreur = e.message; }

  res.json(diag);
});

app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT NOW()');
    res.json({ 
      status: 'OK', 
      database: 'connected', 
      version: '3.3',
      brevo: BREVO_API_KEY ? 'configured' : 'not configured',
      admin_email: ADMIN_EMAIL ? 'configured' : 'not configured'
    });
  } catch (err) {
    res.json({ status: 'OK', database: 'error: ' + err.message });
  }
});

// Récupère le prix au m² DVF d'une commune (appelé quand l'agent saisit le code postal)
// Réponse rapide pour pré-remplir le champ prix. Protégé par auth.
app.get('/api/prix-secteur', requireAuth, async (req, res) => {
  try {
    const { code_postal, commune } = req.query;
    const cp = code_postal || extraireCodePostal(commune);
    if (!cp) return res.json({ success: false, error: 'Code postal manquant' });
    const dvf = await getDVFData(cp, commune);
    if (!dvf) {
      return res.json({ success: false, error: 'Pas de données DVF pour cette commune' });
    }
    res.json({
      success: true,
      commune: dvf.commune,
      code_insee: dvf.code_insee,
      maison: dvf.maison,
      appartement: dvf.appartement,
      source: dvf.source
    });
  } catch (error) {
    console.error('Erreur prix-secteur:', error);
    res.json({ success: false, error: error.message });
  }
});

// ============================================================
// ROUTES BRANDING AGENCE (Mon agence)
// ============================================================

app.get('/api/agent/branding', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT agence_nom, agence_telephone, agence_adresse, agence_carte_t, agence_agent_nom, agence_logo, agence_email, agence_site FROM users WHERE id = $1',
      [req.user.id]
    );
    const row = result.rows[0] || {};
    res.json({ success: true, branding: {
      agence_nom: row.agence_nom || '',
      agence_telephone: row.agence_telephone || '',
      agence_adresse: row.agence_adresse || '',
      agence_carte_t: row.agence_carte_t || '',
      agence_agent_nom: row.agence_agent_nom || '',
      agence_logo: row.agence_logo || null,
      agence_email: row.agence_email || '',
      agence_site: row.agence_site || ''
    }});
  } catch (error) {
    res.json({ success: false, error: error.message });
  }
});

app.post('/api/agent/branding', requireAuth, express.json({ limit: '2mb' }), async (req, res) => {
  try {
    const { agence_nom, agence_telephone, agence_adresse, agence_carte_t, agence_agent_nom, agence_logo, agence_email, agence_site } = req.body;
    const cut = (v, n) => (v ? String(v).trim().slice(0, n) : null) || null;
    await pool.query(
      `UPDATE users SET agence_nom=$1, agence_telephone=$2, agence_adresse=$3, agence_carte_t=$4, agence_agent_nom=$5, agence_logo=$6, agence_email=$7, agence_site=$8 WHERE id=$9`,
      [cut(agence_nom, 255), cut(agence_telephone, 50), cut(agence_adresse, 500), cut(agence_carte_t, 50), cut(agence_agent_nom, 255), agence_logo || null, cut(agence_email, 255), cut(agence_site, 255), req.user.id]
    );
    res.json({ success: true });
  } catch (error) {
    res.json({ success: false, error: error.message });
  }
});

// Charge les coefficients DPE depuis la DB (avec cache mémoire 1h)
let dpeCoeffCache = null;
let dpeCoeffCacheAt = 0;
async function getDpeCoefficients() {
  if (dpeCoeffCache && Date.now() - dpeCoeffCacheAt < 3600000) return dpeCoeffCache;
  try {
    const r = await pool.query('SELECT classe, ajustement_pct FROM dpe_coefficients');
    const map = {};
    for (const row of r.rows) map[row.classe] = parseFloat(row.ajustement_pct);
    dpeCoeffCache = map;
    dpeCoeffCacheAt = Date.now();
    return map;
  } catch { return {}; }
}

// Construit un bloc texte DPE à injecter dans le prompt IA
async function buildDpeContext(dpeData) {
  if (!dpeData || !dpeData.classe_energie) return '';
  const classe = dpeData.classe_energie.toUpperCase();
  const coeffs = await getDpeCoefficients();
  const pct = coeffs[classe];
  const labelClasse = { A: 'Excellent (A)', B: 'Très bien (B)', C: 'Bien (C)', D: 'Moyen (D)', E: 'Énergivore (E)', F: 'Passoire (F)', G: 'Passoire urgente (G)' };
  let bloc = `\n=== DPE (open data ADEME) ===\n`;
  bloc += `Classe énergie : ${classe} — ${labelClasse[classe] || classe}\n`;
  if (dpeData.ges) bloc += `Étiquette GES : ${dpeData.ges}\n`;
  if (dpeData.annee_construction) bloc += `Année de construction : ${dpeData.annee_construction}\n`;
  if (dpeData.surface) bloc += `Surface DPE : ${dpeData.surface} m²\n`;
  if (dpeData.date_validite) bloc += `Date de validité : ${dpeData.date_validite}\n`;
  if (pct !== undefined) {
    if (pct > 0) {
      bloc += `\nIMPACT DPE SUR LE PRIX : classe ${classe} → SURCOTE estimée de +${pct}% par rapport à la médiane DVF. Ce bien est plus économe en énergie que la moyenne des ventes comparables — valorise cet avantage dans l'estimation.\n`;
    } else if (pct < 0) {
      bloc += `\nIMPACT DPE SUR LE PRIX : classe ${classe} → DÉCOTE estimée de ${pct}% par rapport à la médiane DVF. `;
      if (classe === 'F' || classe === 'G') {
        bloc += `Ce bien est une passoire énergétique soumise aux restrictions de location (loi Climat). Intègre obligatoirement une estimation du coût de rénovation énergétique nécessaire pour atteindre la classe D minimum et mentionne l'impact sur la valeur.\n`;
      } else {
        bloc += `Ajuste l'estimation à la baisse selon l'état énergétique constaté.\n`;
      }
    } else {
      bloc += `\nIMPACT DPE SUR LE PRIX : classe ${classe} → neutre (dans la norme du secteur).\n`;
    }
  }
  bloc += `=== FIN DPE ===\n`;
  return bloc;
}

// DPE fallback ADEME open data — requêté après sélection adresse BAN
app.get('/api/agent/dpe-ademe', requireAuth, async (req, res) => {
  try {
    const { adresse } = req.query;
    if (!adresse) return res.json({ success: false });
    // Deux datasets : logements existants + neufs
    const fields = 'classe_consommation_energie,etiquette_ges,annee_construction_dpe,surface_habitable_logement,date_fin_validite_dpe,numero_dpe';
    const urls = [
      `https://data.ademe.fr/data-fair/api/v1/datasets/dpe-v2-logements-existants/lines?q=${encodeURIComponent(adresse)}&select=${fields}&size=3&sort=-date_fin_validite_dpe`,
      `https://data.ademe.fr/data-fair/api/v1/datasets/dpe-v2-logements-neufs/lines?q=${encodeURIComponent(adresse)}&select=${fields}&size=2&sort=-date_fin_validite_dpe`
    ];
    let item = null;
    for (const url of urls) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) continue;
        const data = await r.json();
        if (data.results && data.results.length > 0) {
          // Préférer le DPE encore valide (date_fin_validite_dpe dans le futur)
          const now = new Date();
          item = data.results.find(x => x.date_fin_validite_dpe && new Date(x.date_fin_validite_dpe) > now)
              || data.results[0];
          break;
        }
      } catch { continue; }
    }
    if (!item) return res.json({ success: false });
    const coeffs = await getDpeCoefficients();
    const classe = (item.classe_consommation_energie || '').toUpperCase();
    res.json({
      success: true,
      classe_energie: classe || null,
      ges: item.etiquette_ges || null,
      annee_construction: item.annee_construction_dpe || null,
      surface: item.surface_habitable_logement || null,
      date_validite: item.date_fin_validite_dpe || null,
      numero_dpe: item.numero_dpe || null,
      ajustement_pct: coeffs[classe] !== undefined ? coeffs[classe] : null
    });
  } catch {
    res.json({ success: false });
  }
});

// Admin : lire / modifier les coefficients DPE
app.get('/api/admin/dpe-coefficients', adminAuth.requireApi, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM dpe_coefficients ORDER BY classe');
    res.json({ success: true, coefficients: r.rows });
  } catch (err) { res.json({ success: false, error: err.message }); }
});

app.post('/api/admin/dpe-coefficients', express.json(), adminAuth.requireApi, async (req, res) => {
  const { classe, ajustement_pct, description } = req.body;
  if (!classe) return res.json({ success: false, error: 'classe requis' });
  try {
    await pool.query(
      `UPDATE dpe_coefficients SET ajustement_pct=$1, description=$2, updated_at=NOW() WHERE classe=$3`,
      [ajustement_pct, description || null, classe.toUpperCase()]
    );
    dpeCoeffCache = null; // invalide le cache
    res.json({ success: true });
  } catch (err) { res.json({ success: false, error: err.message }); }
});

// ============================================================
// ROUTES ANALYSE IA (avec helper Claude)
// ============================================================

// Convertit un fichier multer en bloc content Claude (image ou document PDF)
async function resizePhotoForApi(buffer) {
  try {
    return await sharp(buffer)
      .resize({ width: 1800, height: 1800, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
  } catch {
    // Format non décodable par sharp (ex. HEIC, fichier corrompu) : impossible de le
    // convertir en JPEG. Renvoyer le buffer brut le ferait passer pour un JPEG valide
    // et planterait l'appel Claude avec une erreur 400 "Could not process image" sans
    // dire quelle photo est en cause. On signale l'échec pour l'exclure explicitement.
    return null;
  }
}

const FILES_API_BETA = 'files-api-2025-04-14';
// Au-delà de ce poids, le base64 inline dans la requête risque de dépasser la limite de taille
// acceptée par l'API Claude (~8 Mo tous documents/photos confondus). On passe alors par l'API
// Files d'Anthropic : le PDF est uploadé une fois (jusqu'à 32 Mo) puis référencé par file_id,
// ce qui ne pèse presque rien dans le corps de la requête d'analyse.
const PDF_INLINE_THRESHOLD = 4 * 1024 * 1024;

async function uploadPdfToAnthropic(file) {
  const uploaded = await anthropic.beta.files.upload({
    file: await Anthropic.toFile(file.buffer, file.originalname || 'document.pdf', { type: 'application/pdf' }),
    betas: [FILES_API_BETA]
  });
  return uploaded.id;
}

async function fileToContent(file, resizedBuffer) {
  if (file.mimetype === 'application/pdf') {
    if (file.buffer.length > PDF_INLINE_THRESHOLD) {
      // Un seul envoi par fichier, même si l'analyse et le relevé des documents le lisent en parallèle
      file.anthropicUpload = file.anthropicUpload || uploadPdfToAnthropic(file);
      const fileId = await file.anthropicUpload;
      return { type: 'document', source: { type: 'file', file_id: fileId } };
    }
    return {
      type: 'document',
      source: { type: 'base64', media_type: 'application/pdf', data: file.buffer.toString('base64') }
    };
  }
  const buf = resizedBuffer || file.buffer;
  return {
    type: 'image',
    source: { type: 'base64', media_type: 'image/jpeg', data: buf.toString('base64') }
  };
}

// Construit les blocs de contenu Claude (texte + images/documents) pour un jeu de photos/documents.
// Partagé entre analyzeWithClaude (analyse initiale) et refineWithClaude (affinement avec nouveaux fichiers).
async function buildFilesContentBlocks(photos = [], extraDocs = [], photoComments = [], docLabels = []) {
  const content = [];
  // Les documents complémentaires (DPE, devis…) peuvent être des images (photo/scan) : ils doivent
  // être redimensionnés comme les photos, sinon l'API refuse toute image > 2000 px dès qu'il y a
  // beaucoup d'images dans la requête (erreur 400 "image dimensions exceed max allowed size").
  for (let i = 0; i < extraDocs.length; i++) {
    const doc = extraDocs[i];
    let resizedDoc = null;
    if (doc.mimetype !== 'application/pdf') {
      resizedDoc = await resizePhotoForApi(doc.buffer);
      if (resizedDoc === null) {
        throw new Error(`Document « ${doc.originalname || 'joint'} » illisible (format non supporté ou fichier corrompu). Retirez-le ou fournissez-le en PDF/JPEG, puis réessayez.`);
      }
    }
    if (docLabels[i]) content.push({ type: 'text', text: docLabels[i] });
    content.push(await fileToContent(doc, resizedDoc));
  }

  const hasAnyComment = Array.isArray(photoComments) && photoComments.some(c => c && c.trim());

  // Instruction TOUJOURS présente : les photos sont numérotées, l'IA doit y faire référence par leur numéro
  if (photos.length > 0) {
    let instructionPhotos = `Les ${photos.length} photo(s) ci-dessous sont NUMÉROTÉES (« Photo 1 », « Photo 2 », etc.) dans l'ordre. RÈGLE IMPORTANTE : à chaque fois que tu décris un constat, un défaut ou un élément visible sur une image, tu DOIS citer le numéro de la photo concernée entre parenthèses (ex : « Fissure au plafond (Photo 3) », « Cuisine à rénover (Photos 2 et 5) »). Cela permet à l'utilisateur de savoir précisément de quelle photo tu parles.`;
    if (hasAnyComment) {
      instructionPhotos += ` Quand l'utilisateur a ajouté une annotation pour une photo, elle apparaît juste avant l'image (« Annotation utilisateur ») et exprime son intention/projet pour la zone (ex : « agrandir cette chambre en deux ») — tu DOIS en tenir compte explicitement, chiffrer si c'est un projet de travaux, et le restituer dans le rapport.`;
    }
    content.push({ type: 'text', text: instructionPhotos });
  }

  const resizedBuffers = await Promise.all(
    photos.map(p => p.mimetype && p.mimetype !== 'application/pdf' ? resizePhotoForApi(p.buffer) : Promise.resolve(null))
  );

  const photosIllisibles = photos
    .map((p, i) => ({ p, i }))
    .filter(({ p, i }) => p.mimetype && p.mimetype !== 'application/pdf' && resizedBuffers[i] === null);
  if (photosIllisibles.length > 0) {
    const numeros = photosIllisibles.map(({ i }) => i + 1).join(', ');
    throw new Error(`Photo${photosIllisibles.length > 1 ? 's' : ''} ${numeros} illisible${photosIllisibles.length > 1 ? 's' : ''} (format non supporté ou fichier corrompu). Retirez-la${photosIllisibles.length > 1 ? 's' : ''} et réessayez.`);
  }

  for (let i = 0; i < photos.length; i++) {
    const photo = photos[i];
    const c = (photoComments && photoComments[i] ? String(photoComments[i]).trim() : '');
    const label = c
      ? `Photo ${i + 1} — Annotation utilisateur : « ${c} »`
      : `Photo ${i + 1}`;
    content.push({ type: 'text', text: label });
    content.push(await fileToContent(photo, resizedBuffers[i]));
  }

  return content;
}

// Sans elle, le modèle présente comme valables des contrôles échus
function dateDuJour() {
  return `Date du jour : ${new Date().toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' })}. Un document ou un contrôle dont la fin de validité est antérieure à cette date est échu : ne le présente jamais comme encore valable. Cette date sert à ton raisonnement : n’écris pas « date du jour » dans le rapport.`;
}

async function analyzeWithClaude(prompt, photos, additionalContext = '', extraDocs = [], photoComments = [], docLabels = []) {
  const content = [{ type: 'text', text: dateDuJour() }];
  if (additionalContext) content.push({ type: 'text', text: additionalContext });
  content.push(...await buildFilesContentBlocks(photos, extraDocs, photoComments, docLabels));
  content.push({ type: 'text', text: prompt });

  let message;
  try {
    message = await anthropic.beta.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 16000,
      messages: [{ role: 'user', content }],
      betas: [FILES_API_BETA]
    }, { timeout: 280 * 1000 });
  } catch (err) {
    // Enrichir le message d'erreur pour faciliter le diagnostic
    const status = err.status || err.statusCode || null;
    const errType = err.constructor && err.constructor.name !== 'Error' ? err.constructor.name : null;
    console.error(`❌ Anthropic API error [${status || 'no status'}] ${errType || ''}: ${err.message}`);
    throw err;
  }

  return message.content[0].text;
}

// Relève DPE et surfaces dans les documents joints, pour les comparer au rapport.
// Retourne null en cas d'échec : le contrôle ne doit jamais bloquer l'analyse.
async function extractDocumentFacts(documents, labels) {
  try {
    const content = await buildFilesContentBlocks([], documents, [], labels);
    content.push({ type: 'text', text: documentCheck.EXTRACTION_PROMPT });
    const message = await anthropic.beta.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 2000,
      tools: [documentCheck.EXTRACTION_TOOL],
      tool_choice: { type: 'tool', name: documentCheck.EXTRACTION_TOOL.name },
      messages: [{ role: 'user', content }],
      betas: [FILES_API_BETA]
    }, { timeout: 120 * 1000, maxRetries: 0 });
    const block = message.content.find(b => b.type === 'tool_use');
    return block ? block.input : null;
  } catch (err) {
    console.error('Relevé des documents impossible :', err.message);
    return null;
  }
}

// Parse le champ comments (JSON array de strings) envoyé en multipart par le front
function parsePhotoComments(raw) {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(c => (c == null ? '' : String(c))) : [];
  } catch (e) {
    return [];
  }
}

// Construit la liste des documents complémentaires (extraDocs) + leurs labels texte,
// à partir des fichiers uploadés via la "Checklist Documentaire" (DPE Global, DTG, EDD, Devis Artisans).
// dpeFiles/assainissementFiles ne portent pas de label (comportement historique inchangé).
function buildExtraDocsWithLabels({ dpeFiles = [], assainissementFiles = [], dpeGlobalFiles = [], dtgFiles = [], eddFiles = [], devisFiles = [] } = {}) {
  const extraDocs = [];
  const docLabels = [];
  const push = (files, label) => files.forEach(f => { extraDocs.push(f); docLabels.push(label); });
  push(dpeFiles, '');
  push(assainissementFiles, '');
  push(dpeGlobalFiles, 'Document fourni : DPE Global de l\'immeuble / de la copropriété (distinct du DPE individuel du lot) — utile pour évaluer les parties communes.');
  push(dtgFiles, 'Document fourni : DTG (Diagnostic Technique Global de la copropriété) — identifie les travaux de copropriété votés ou à prévoir et leur impact financier sur le lot.');
  push(eddFiles, 'Document fourni : EDD (État Descriptif de Division) — identifie les tantièmes/millièmes de copropriété du lot.');
  push(devisFiles, 'Document fourni : Devis d\'artisan — chiffrage réel du marché local, à confronter à ton estimation de travaux et à commenter dans le rapport.');
  return { extraDocs, docLabels };
}

// Parse une liste de libellés séparés par des virgules (ex: "Jardin, Terrasse") en tableau propre.
function parseCsvList(str) {
  return (str || '').split(',').map(s => s.trim()).filter(Boolean);
}

// Parse un tableau JSON envoyé par le front (ex: mapping fichier -> chemin de lot, "1-2-1").
// Retourne [] si absent ou invalide (comportement "aucun lot connu", jamais une exception).
function parseJsonArray(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

// Construit le bloc de contexte "DÉCOUPAGE PAR LOT" (Marchand de Biens) à partir des lots
// finaux (feuilles de l'arbre existant/projet — voir buildLotsFromTree côté front) envoyés
// par le front : nom, surface, nature, état actuel, opérations, création de valeur, revente.
function buildLotsContextBlock(lots) {
  if (!Array.isArray(lots) || lots.length === 0) return '';
  let bloc = `\n## DÉCOUPAGE PAR LOT (${lots.length} lot${lots.length > 1 ? 's' : ''} au final, après division éventuelle)\n`;
  lots.forEach((lot, idx) => {
    const nom = lot.name || ('Lot ' + (idx + 1));
    bloc += `\n### ${nom}\n`;
    bloc += `- Surface${lot.m2Jardin ? ' habitable' : ''} : ${lot.m2 ? lot.m2 + ' m²' : 'non précisée'}\n`;
    if (Number(lot.m2Jardin) > 0) bloc += `- Surface de jardin : ${lot.m2Jardin} m²\n`;
    bloc += `- Nature : ${lot.type || 'non précisée'}${lot.terrainSubtype ? ' — ' + lot.terrainSubtype : ''}\n`;
    if (lot.etage) bloc += `- Étage : ${lot.etage}\n`;
    if (Array.isArray(lot.currentFeatures) && lot.currentFeatures.length) {
      bloc += `- État actuel (avant travaux) : ${lot.currentFeatures.join(', ')}\n`;
    } else {
      bloc += `- État actuel (avant travaux) : aucune caractéristique déclarée\n`;
    }
    if (Array.isArray(lot.operations) && lot.operations.length) {
      bloc += `- Opération(s) prévue(s) sur ce lot : ${lot.operations.join(', ')}\n`;
    }
    if (Array.isArray(lot.plannedFeatures) && lot.plannedFeatures.length) {
      bloc += `- Création de valeur prévue (chiffre le coût ET la plus-value de chacune) : ${lot.plannedFeatures.join(', ')}\n`;
    }
    if (lot.precisions) bloc += `- Précisions sur ce lot : ${lot.precisions}\n`;
    bloc += `- Budget travaux estimé par l'utilisateur pour ce lot : ${lot.travaux ? lot.travaux + ' €' : 'non précisé — à estimer'}\n`;
    if (lot.travauxDesc) bloc += `- Détail des coûts de travaux donné par l'utilisateur pour ce lot : ${lot.travauxDesc}\n`;
    bloc += `- Prix de revente visé par l'utilisateur : ${lot.revente ? lot.revente + ' €' : 'non précisé — à estimer'}\n`;
    if (lot.documentsNotes) bloc += `- Précisions documents : ${lot.documentsNotes}\n`;
    if (lot.devisNotes) bloc += `- Précisions devis : ${lot.devisNotes}\n`;
    if (lot.photosNotes) bloc += `- Précisions photos : ${lot.photosNotes}\n`;
  });
  const totalRevente = lots.reduce((sum, l) => sum + (parseFloat(l.revente) || 0), 0);
  if (totalRevente > 0) bloc += `\nSomme des prix de revente visés (tous lots) : ${totalRevente} €\n`;
  return bloc;
}

// Compare les caractéristiques "Existant" et "Projet" (double évaluation MB / Investisseur)
// et calcule les leviers de création de valeur (nouveautés prévues non présentes à l'achat).
function buildFeaturesValeurBloc(current, planned) {
  const cur = parseCsvList(current);
  const plan = parseCsvList(planned);
  if (cur.length === 0 && plan.length === 0) return '';
  const nouveautes = plan.filter(f => !cur.includes(f));
  let bloc = `\n## CARACTÉRISTIQUES DU BIEN — EXISTANT vs PROJET\nCaractéristiques déjà présentes à l'achat (état actuel) : ${cur.length ? cur.join(', ') : 'aucune déclarée'}\n`;
  if (plan.length) bloc += `Caractéristiques prévues après travaux (projet) : ${plan.join(', ')}\n`;
  if (nouveautes.length) {
    bloc += `LEVIERS DE CRÉATION DE VALEUR (différence Existant → Projet) — chiffre impérativement le coût de création de chacun de ces éléments ET la plus-value qu'il apporte au prix de revente estimé : ${nouveautes.join(', ')}\n`;
  }
  return bloc;
}

// Helper : bloc de précisions utilisateur à injecter dans le contexte si fourni
function precisionsBlock(precisions) {
  const p = (precisions || '').trim();
  if (!p) return '';
  return `\n═══════════════════════════════════════════════════════════
PRÉCISIONS OBLIGATOIRES DE L'UTILISATEUR (à intégrer impérativement dans le rapport, dans les sections les plus pertinentes — chiffrer si c'est un coût, lister si ce sont des travaux, mentionner explicitement dans le PDF) :

${p}
═══════════════════════════════════════════════════════════

`;
}

// Helper : analyse Claude pour l'affinement — texte seul, ou avec de nouvelles photos/documents ajoutés par l'utilisateur
async function refineWithClaude(systemPrompt, previousAnalysis, instructions, context, newPhotos = [], newDocs = [], photoComments = [], docLabels = []) {
  const userPrompt = `${dateDuJour()}

${context || ''}Voici l'analyse précédente que tu avais produite :

═══════════════════════════════════════════════════════════
${previousAnalysis}
═══════════════════════════════════════════════════════════

L'utilisateur souhaite l'affiner avec les consignes suivantes :

═══════════════════════════════════════════════════════════
${instructions}
═══════════════════════════════════════════════════════════

CONSIGNE :
- Réécris l'analyse COMPLÈTE en intégrant les consignes ci-dessus.
- GARDE EXACTEMENT le même format de réponse (mêmes titres de sections, mêmes balises markdown # ## ###, mêmes tableaux markdown |...|).
- Ne supprime aucune section utile. Modifie, ajoute ou affine selon les consignes.
- N'invente pas d'informations factuelles nouvelles que tu ne pourrais pas déduire de l'analyse précédente, des consignes${(newPhotos.length || newDocs.length) ? ' et des nouveaux fichiers fournis ci-dessous' : ''}.
- Si une consigne contredit l'analyse précédente, applique la consigne de l'utilisateur — c'est lui qui décide.
- Réponds UNIQUEMENT avec l'analyse réécrite, sans préambule ni commentaire.

${systemPrompt}`;

  const hasNewFiles = newPhotos.length > 0 || newDocs.length > 0;

  if (!hasNewFiles) {
    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 16000,
      messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }]
    });
    return message.content[0].text;
  }

  const content = [];
  content.push(...await buildFilesContentBlocks(newPhotos, newDocs, photoComments, docLabels));
  content.push({
    type: 'text',
    text: `Les fichiers ci-dessus sont de NOUVEAUX documents/photos que l'utilisateur ajoute à l'occasion de cet affinement (ils ne faisaient pas partie de l'analyse initiale) — prends-les en compte pour compléter ou corriger le rapport, en citant leur numéro comme indiqué ci-dessus le cas échéant.`
  });
  content.push({ type: 'text', text: userPrompt });

  const message = await anthropic.beta.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 16000,
    messages: [{ role: 'user', content }],
    betas: [FILES_API_BETA]
  }, { timeout: 280 * 1000 });

  return message.content[0].text;
}

// ============================================================
// ROUTE EXPRESS — Chiffrage rapide (1 crédit, ~30 secondes)
// ============================================================
app.post('/api/analyze/express', aiLimiter, requireAuth, checkCredits, upload.fields([{ name: 'photos', maxCount: 5 }, { name: 'documents', maxCount: 20 }]), async (req, res) => {
  try {
    const { context_bien, description, documents_notes } = req.body;
    const photos = (req.files && req.files.photos) || [];
    const documentsFiles = (req.files && req.files.documents) || [];
    if (photos.length === 0) return res.status(400).json({ error: 'Aucune photo' });
    if (photos.length > 5) return res.status(400).json({ error: 'Maximum 5 photos autorisées pour cette analyse.' });
    const documentsNote = documentsFiles.length > 0
      ? `\nDes documents sont joints (voir ci-dessous, avant les photos) — ils ne sont PAS étiquetés par type : identifie toi-même parmi eux le DPE ou tout autre diagnostic, d'après leur contenu. Utilise SES VALEURS RÉELLES pour le DPE repéré (classe, kWh/m²/an, GES) — pas d'estimation.\n`
      : '';
    const documentsNotesBlock = documents_notes && documents_notes.trim()
      ? `\nPrécisions transmises par le client sur les documents fournis : ${documents_notes.trim()}\n`
      : '';
    const context = [
      context_bien ? `Contexte du bien : ${context_bien}` : '',
      description ? `Description : ${description}` : '',
      documentsNote,
      documentsNotesBlock
    ].filter(Boolean).join('\n');
    const docLabels = documentsFiles.map(() => 'Document fourni — nature à identifier toi-même (DPE ou tout autre diagnostic).');
    const analysis = await analyzeWithClaude(PROMPTS.express, photos, context, documentsFiles, [], docLabels);
    await incrementAnalysesCounter(req.user.id, 'express', req.creditCost || 1);
    if (!res.headersSent) res.json({ success: true, analysis, mode: 'express' });
  } catch (error) {
    console.error('Erreur express:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

app.post('/api/analyze/visite', aiLimiter, requireAuth, checkAnalysesQuota, upload.fields([{ name: 'photos', maxCount: 20 }, { name: 'documents', maxCount: 20 }, { name: 'devis', maxCount: 20 }]), async (req, res) => {
  try {
    const { surface, location, precisions, visite_type, prix_achat, loyer_vise, mode_exploitation, regime_fiscal, tmi, prix_m2_agent, documents_notes, devis_notes, photos_notes, property_features_current, property_features_planned } = req.body;
    const photos = (req.files && req.files.photos) || [];
    const documentsFiles = (req.files && req.files.documents) || [];
    const devisFiles = (req.files && req.files.devis) || [];
    if (photos.length === 0) return res.status(400).json({ error: 'Aucune photo' });
    if (photos.length > 20) return res.status(400).json({ error: 'Maximum 20 photos autorisées pour cette analyse.' });
    const isLocatif = visite_type === 'locatif';
    const documentsNote = documentsFiles.length > 0
      ? `\nDes documents sont joints (voir ci-dessous, avant les photos) — ils ne sont PAS étiquetés par type : identifie toi-même parmi eux le DPE, un éventuel DPE Global d'immeuble, un rapport d'assainissement/SPANC, un DTG, une EDD, ou tout autre diagnostic, d'après leur contenu. Utilise SES VALEURS RÉELLES pour le DPE repéré (classe, kWh/m²/an, GES) — pas d'estimation. Si un rapport d'assainissement signale une non-conformité, intègre les travaux obligatoires avec leurs coûts dans la section travaux urgents.\n`
      : `\nAucun document fourni — estime la classe énergétique probable à partir des photos et de l'année de construction visible.\n`;
    const documentsNotesBlock = documents_notes && documents_notes.trim()
      ? `\nPrécisions transmises par le client sur les documents fournis : ${documents_notes.trim()}\n`
      : '';
    const devisNotesBlock = devis_notes && devis_notes.trim()
      ? `\nPrécisions transmises par le client sur les devis artisans fournis : ${devis_notes.trim()}\n`
      : '';
    const photosNotesBlock = photos_notes && photos_notes.trim()
      ? `\nPrécisions transmises par le client sur les photos fournies : ${photos_notes.trim()}\n`
      : '';
    let context = `Surface : ${surface || 'non précisée'} m²\nLocalisation : ${location || 'non précisée'}\n${documentsNote}${documentsNotesBlock}${devisNotesBlock}${photosNotesBlock}`;
    if (isLocatif) {
      context += prix_achat ? `Prix d'achat envisagé : ${prix_achat} €\n` : '';
      context += loyer_vise ? `Loyer mensuel visé par l'investisseur : ${loyer_vise} €/mois HC\n` : '';
      context += mode_exploitation ? `Mode d'exploitation : ${mode_exploitation}\n` : '';
      context += regime_fiscal ? `Régime fiscal envisagé : ${regime_fiscal}\n` : '';
      context += tmi ? `TMI (tranche marginale d'imposition) de l'utilisateur : ${tmi}\n` : '';
      context += buildFeaturesValeurBloc(property_features_current, property_features_planned);
    }
    const cpV = extraireCodePostal(location);
    const dvfV = await getDVFData(cpV, extraireNomCommune(location));
    context += buildDVFContext(dvfV, prix_m2_agent);
    context += '\n' + precisionsBlock(precisions);
    const prompt = isLocatif ? PROMPTS.visite_locatif : PROMPTS.visite;
    const photoComments = parsePhotoComments(req.body.comments);
    const extraDocs = [];
    const docLabels = [];
    documentsFiles.forEach(f => { extraDocs.push(f); docLabels.push('Document fourni — nature à identifier toi-même (DPE, DPE Global, assainissement/SPANC, DTG, EDD, ou tout autre diagnostic).'); });
    devisFiles.forEach(f => { extraDocs.push(f); docLabels.push('Devis d\'artisan fourni — chiffrage réel du marché local, à confronter à ton estimation de travaux et à commenter dans le rapport.'); });
    const analysis = await analyzeWithClaude(prompt, photos, context, extraDocs, photoComments, docLabels);
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    if (!res.headersSent) res.json({ success: true, analysis });
  } catch (error) {
    console.error('Erreur visite:', error);

    if (error.status === 413 || (error.message && error.message.includes('request_too_large'))) {
      if (!res.headersSent) return res.status(413).json({ error: 'Un document est trop volumineux (limite 32 Mo par fichier). Compressez-le et réessayez, ou lancez l\'analyse sans ce fichier et ajoutez-le ensuite.' });
      return;
    }

    if (NOTIFICATION_EMAIL && BREVO_API_KEY) {
      sendEmail(NOTIFICATION_EMAIL, '⚠️ Erreur RénoExpert', emailTemplate(
        'Erreur technique',
        `<p>Une erreur s'est produite sur le mode <strong>Visite</strong> :</p>
         <pre style="background: #ffe6e8; padding: 10px; border-radius: 6px;">${error.message}</pre>`
      ));
    }

    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

app.post('/api/analyze/reparation', aiLimiter, requireAuth, checkAnalysesQuota, upload.fields([{ name: 'photos', maxCount: 10 }, { name: 'documents', maxCount: 20 }]), async (req, res) => {
  try {
    const { description, precisions, documents_notes } = req.body;
    const photos = (req.files && req.files.photos) || [];
    const documentsFiles = (req.files && req.files.documents) || [];
    if (photos.length === 0) return res.status(400).json({ error: 'Aucune photo' });
    if (photos.length > 10) return res.status(400).json({ error: 'Maximum 10 photos autorisées pour cette analyse.' });
    const documentsNote = documentsFiles.length > 0
      ? `\nDes documents sont joints (voir ci-dessous, avant les photos) — ils ne sont PAS étiquetés par type : identifie toi-même leur nature (devis, DPE, diagnostic, etc.) d'après leur contenu et utilise leurs valeurs réelles.\n`
      : '';
    const documentsNotesBlock = documents_notes && documents_notes.trim()
      ? `\nPrécisions transmises par le client sur les documents fournis : ${documents_notes.trim()}\n`
      : '';
    const context = (description ? `Description : ${description}\n\n` : '') + precisionsBlock(precisions) + documentsNote + documentsNotesBlock;
    const photoComments = parsePhotoComments(req.body.comments);
    const docLabels = documentsFiles.map(() => 'Document fourni — nature à identifier toi-même (devis, DPE, diagnostic, etc.).');
    const analysis = await analyzeWithClaude(PROMPTS.reparation, photos, context, documentsFiles, photoComments, docLabels);
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    if (!res.headersSent) res.json({ success: true, analysis });
  } catch (error) {
    console.error('Erreur reparation:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

app.post('/api/analyze/agent', aiLimiter, requireAuth, checkAnalysesQuota, upload.fields([{ name: 'photos', maxCount: 30 }, { name: 'documents', maxCount: 20 }, { name: 'devis', maxCount: 20 }]), async (req, res) => {
  try {
    const { surface, location, agence_nom, agent_nom, precisions, plus_values, prix_m2_agent, potentiel, documents_notes, devis_notes, photos_notes, dpe_ademe_data } = req.body;
    const photos = (req.files && req.files.photos) || [];
    const documentsFiles = (req.files && req.files.documents) || [];
    const devisFiles = (req.files && req.files.devis) || [];
    if (photos.length === 0) return res.status(400).json({ error: 'Aucune photo' });
    if (photos.length > 30) return res.status(400).json({ error: 'Maximum 30 photos autorisées pour cette analyse.' });

    const documentsNote = documentsFiles.length > 0
      ? `\nDes documents sont joints (voir ci-dessous, avant les photos) — ils ne sont PAS étiquetés par type : identifie toi-même parmi eux le DPE, un rapport d'assainissement/SPANC, un DTG (diagnostic technique global copropriété), une EDD, ou tout autre diagnostic, d'après leur contenu. Utilise SES VALEURS RÉELLES pour le DPE repéré (classe, kWh/m²/an, GES) — pas d'estimation. Si un rapport d'assainissement signale une non-conformité, intègre les travaux obligatoires et leur coût dans la fiche.\n`
      : `\nAucun document fourni à ce stade — précise dans la fiche "(estimé)" pour les données énergie/GES et indique en notes finales que le dossier peut être ajouté ultérieurement.\n`;
    const documentsNotesBlock = documents_notes && documents_notes.trim()
      ? `\nPrécisions transmises par l'agent sur les documents fournis : ${documents_notes.trim()}\n`
      : '';
    const devisNotesBlock = devis_notes && devis_notes.trim()
      ? `\nPrécisions transmises par l'agent sur les devis artisans fournis : ${devis_notes.trim()}\n`
      : '';
    const photosNotesBlock = photos_notes && photos_notes.trim()
      ? `\nPrécisions transmises par l'agent sur les photos fournies : ${photos_notes.trim()}\n`
      : '';
    const pvBlock = plus_values && plus_values.trim()
      ? `\nPlus-values cochées par l'agent (à intégrer EXPLICITEMENT dans Atouts + à chiffrer dans Prix de marché) :\n${plus_values.trim()}\n`
      : '';
    const potentielBlock = potentiel && potentiel.trim()
      ? `\nPOTENTIEL DU BIEN signalé par l'agent (TRÈS IMPORTANT pour l'estimation) : ${potentiel.trim()}\nCe potentiel crée une valeur au-delà du simple prix au m² — explique-le dans la fiche et chiffre la plus-value réalisable.\n`
      : '';

    let dpeAdemeBloc = '';
    let dpeAdemeData = null;
    if (documentsFiles.length === 0 && dpe_ademe_data) {
      try {
        dpeAdemeData = typeof dpe_ademe_data === 'string' ? JSON.parse(dpe_ademe_data) : dpe_ademe_data;
        dpeAdemeBloc = await buildDpeContext(dpeAdemeData);
      } catch { /* données malformées, on ignore */ }
    }

    const cp = extraireCodePostal(location);
    const nomCommune = extraireNomCommune(location);
    const dvf = await getDVFData(cp, nomCommune);
    const dvfBloc = buildDVFContext(dvf, prix_m2_agent);

    const context = `Surface : ${surface} m²\nLocalisation : ${location}\nAgence : ${agence_nom}\nAgent : ${agent_nom}\n${documentsNote}${dpeAdemeBloc}${documentsNotesBlock}${devisNotesBlock}${photosNotesBlock}${pvBlock}${potentielBlock}\n${dvfBloc}\n` + precisionsBlock(precisions);
    const photoComments = parsePhotoComments(req.body.comments);
    const extraDocs = [];
    const docLabels = [];
    documentsFiles.forEach(f => { extraDocs.push(f); docLabels.push('Document fourni — nature à identifier toi-même (DPE, assainissement/SPANC, DTG, EDD, ou tout autre diagnostic).'); });
    devisFiles.forEach(f => { extraDocs.push(f); docLabels.push('Devis d\'artisan fourni — chiffrage réel du marché local, à confronter à ton estimation de travaux et à commenter dans le rapport.'); });
    const analysis = await analyzeWithClaude(PROMPTS.agent, photos, context, extraDocs, photoComments, docLabels);
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    if (!res.headersSent) res.json({
      success: true, analysis, agence_nom, agent_nom,
      dpe_fourni: documentsFiles.length > 0,
      dpe_ademe: dpeAdemeData ? { classe: dpeAdemeData.classe_energie, ajustement_pct: dpeAdemeData.ajustement_pct } : null,
      dvf_utilise: !!dvf
    });
  } catch (error) {
    console.error('Erreur agent:', error);
    if (error.status === 413 || (error.message && error.message.includes('request_too_large'))) {
      if (!res.headersSent) return res.status(413).json({ error: 'Un document est trop volumineux (limite 32 Mo par fichier). Compressez-le et réessayez, ou lancez l\'analyse sans ce fichier et ajoutez-le ensuite.' });
      return;
    }
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

app.post('/api/analyze/marchand', aiLimiter, requireAuth, checkAnalysesQuota, uploadMarchand.fields([{ name: 'photos', maxCount: 50 }, { name: 'documents', maxCount: 60 }, { name: 'devis', maxCount: 60 }]), async (req, res) => {
  try {
    const { surface, prix_demande, location, annee_construction, mb_societe, precisions, prix_m2_agent, documents_shared, documents_notes_shared, devis_shared, devis_notes_shared } = req.body;
    const photos = (req.files && req.files.photos) || [];
    const documentsFiles = (req.files && req.files.documents) || [];
    const devisFiles = (req.files && req.files.devis) || [];
    if (photos.length === 0) return res.status(400).json({ error: 'Aucune photo' });
    if (photos.length > 50) return res.status(400).json({ error: 'Maximum 50 photos autorisées pour cette analyse (tous lots confondus).' });

    let lots = [];
    try { lots = JSON.parse(req.body.lots_json || '[]'); } catch (e) { lots = []; }
    if (!Array.isArray(lots) || lots.length === 0) lots = [{ name: 'Lot 1' }];

    const documentsShared = documents_shared === 'true';
    const documentsLotMap = documentsShared ? [] : parseJsonArray(req.body.documents_lot_map);
    const devisShared = devis_shared === 'true';
    const devisLotMap = devisShared ? [] : parseJsonArray(req.body.devis_lot_map);
    const photosLotMap = parseJsonArray(req.body.photos_lot_map);

    const documentsNote = documentsFiles.length > 0
      ? `\nDes documents sont joints (voir ci-dessous, avant les photos) — ils ne sont PAS étiquetés par type : identifie toi-même parmi eux le DPE, un éventuel DPE Global d'immeuble, un rapport d'assainissement/SPANC, un DTG (diagnostic technique global copropriété) et/ou une EDD (état descriptif de division) d'après leur contenu. Utilise SES VALEURS RÉELLES pour le DPE repéré (classe, kWh/m²/an, GES) et chiffre le coût de rénovation énergétique pour atteindre la classe B ou C visée MB. Si un rapport d'assainissement signale une non-conformité, intègre les travaux obligatoires et leur coût dans le tableau financier MB.\n`
      : `\nAucun document fourni — estime la classe énergétique probable d'après les photos et l'année de construction.\n`;
    const documentsNotesBlock = documentsShared && documents_notes_shared && documents_notes_shared.trim()
      ? `\nPrécisions transmises par l'utilisateur sur les documents fournis (communs à tous les lots) : ${documents_notes_shared.trim()}\n`
      : '';
    const devisNotesBlock = devisShared && devis_notes_shared && devis_notes_shared.trim()
      ? `\nPrécisions transmises par l'utilisateur sur les devis fournis (communs à tous les lots) : ${devis_notes_shared.trim()}\n`
      : '';
    const cp = extraireCodePostal(location);
    const nomCommune = extraireNomCommune(location);
    const dvf = await getDVFData(cp, nomCommune);
    const dvfBloc = buildDVFContext(dvf, prix_m2_agent);
    const lotsContextBloc = buildLotsContextBlock(lots);
    const context = `Société MB : ${mb_societe}
Localisation : ${location}
Surface totale : ${surface} m²
Année construction : ${annee_construction}
Prix demandé : ${prix_demande} €
${documentsNote}${documentsNotesBlock}${devisNotesBlock}${lotsContextBloc}
${dvfBloc}
IMPORTANT : Frais notaire MB = 3% du prix d'achat (article 1115 CGI)
Pour le prix de REVENTE après travaux, base-toi sur les données DVF ci-dessus. Un bien intégralement rénové se situe généralement dans le haut de la fourchette du secteur, mais reste PRUDENT : ne dépasse la médiane que si l'état constaté sur les photos et le niveau de finition le justifient clairement, et donne une fourchette (prix bas prudent / prix réaliste / prix haut si tout se passe bien) plutôt qu'un chiffre unique optimiste — un marchand de biens a besoin d'une marge de sécurité réaliste sur sa revente, pas d'une estimation flatteuse qui fausserait la rentabilité de l'opération.

` + precisionsBlock(precisions);

    // Photos : on préfixe chaque commentaire par son lot pour que l'IA rattache chaque photo au bon lot
    const rawPhotoComments = parsePhotoComments(req.body.comments);
    const photoComments = photos.map((_, i) => {
      const lotPath = photosLotMap[i];
      const tag = lotPath === 'ALL' ? '[Tous les lots] ' : (lotPath ? `[Lot ${lotPath}] ` : '');
      return tag + (rawPhotoComments[i] || '');
    });

    // Documents / devis : chaque fichier reçoit un label indiquant à quel lot il se rapporte
    const extraDocs = [];
    const docLabels = [];
    documentsFiles.forEach((f, idx) => {
      extraDocs.push(f);
      docLabels.push(documentsShared
        ? 'Document fourni (commun à TOUS les lots) — nature à identifier toi-même (DPE, DPE Global, assainissement/SPANC, DTG, EDD...).'
        : `Document fourni pour le LOT ${documentsLotMap[idx] || '?'} — nature à identifier toi-même (DPE, DPE Global, assainissement/SPANC, DTG, EDD...).`);
    });
    devisFiles.forEach((f, idx) => {
      extraDocs.push(f);
      docLabels.push(devisShared
        ? 'Devis d\'artisan fourni (commun à TOUS les lots) — chiffrage réel à confronter à ton estimation.'
        : `Devis d'artisan fourni pour le LOT ${devisLotMap[idx] || '?'} — chiffrage réel à confronter à ton estimation pour ce lot.`);
    });

    const [rawAnalysis, facts] = await Promise.all([
      analyzeWithClaude(PROMPTS.marchand, photos, context, extraDocs, photoComments, docLabels),
      documentsFiles.length ? extractDocumentFacts(documentsFiles, docLabels.slice(0, documentsFiles.length)) : Promise.resolve(null)
    ]);
    const checked = documentsFiles.length
      ? documentCheck.addDocumentSection(rawAnalysis, facts, { surface, lots, documentCount: documentsFiles.length })
      : rawAnalysis;
    const prix_revente_vise = lots.reduce((total, lot) => total + (parseFloat(lot.revente) || 0), 0);
    const { analysis, check } = guardMerchantReport(checked, { prix_demande, prix_revente_vise });
    if (!check.complete) console.warn('Contrôle financier marchand incomplet :', check.reason);
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    const frais_notaire_mb_3pct = Math.round(parseFloat(prix_demande) * 0.03);
    if (!res.headersSent) res.json({ success: true, analysis, frais_notaire_mb_3pct, dvf_utilise: !!dvf });
  } catch (error) {
    console.error('Erreur marchand:', error);
    if (error.status === 413 || (error.message && error.message.includes('request_too_large'))) {
      if (!res.headersSent) return res.status(413).json({ error: 'Un document est trop volumineux (limite 32 Mo par fichier). Compressez-le et réessayez, ou lancez l\'analyse sans ce fichier et ajoutez-le ensuite.' });
      return;
    }
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

// ============================================================
// ROUTES D'AFFINEMENT (sans photos, sur la base d'une analyse précédente)
// ============================================================

// Lit les nouvelles photos/documents/devis d'une requête de refine multipart (req.files peut être vide en JSON pur)
function extractRefineFiles(req) {
  const files = req.files || {};
  const photos = files.photos || [];
  const documentsFiles = files.documents || [];
  const devisFiles = files.devis || [];
  const docLabels = [];
  const extraDocs = [];
  documentsFiles.forEach(f => { extraDocs.push(f); docLabels.push('Nouveau document fourni par l\'utilisateur lors de l\'affinement — nature à identifier toi-même (DPE, DPE Global, assainissement/SPANC, DTG, EDD, ou tout autre diagnostic).'); });
  devisFiles.forEach(f => { extraDocs.push(f); docLabels.push('Nouveau devis d\'artisan fourni par l\'utilisateur lors de l\'affinement — chiffrage réel du marché local, à confronter à ton estimation de travaux et à commenter dans le rapport.'); });
  const photoComments = parsePhotoComments(req.body.comments);
  return { photos, extraDocs, docLabels, photoComments };
}

app.post('/api/refine/visite', aiLimiter, requireAuth, checkCredits, upload.fields([{ name: 'photos', maxCount: 20 }, { name: 'documents', maxCount: 20 }, { name: 'devis', maxCount: 20 }]), async (req, res) => {
  try {
    const { previousAnalysis, instructions, surface, location } = req.body;
    if (!previousAnalysis || !instructions) return res.status(400).json({ error: 'previousAnalysis et instructions requis' });
    const context = `Surface : ${surface || 'non précisée'} m²\nLocalisation : ${location || 'non précisée'}\n\n`;
    const { photos, extraDocs, docLabels, photoComments } = extractRefineFiles(req);
    const analysis = await refineWithClaude(PROMPTS.visite, previousAnalysis, instructions, context, photos, extraDocs, photoComments, docLabels);
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    res.json({ success: true, analysis });
  } catch (error) {
    console.error('Erreur refine visite:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/refine/reparation', aiLimiter, requireAuth, checkCredits, upload.fields([{ name: 'photos', maxCount: 10 }, { name: 'documents', maxCount: 20 }]), async (req, res) => {
  try {
    const { previousAnalysis, instructions, description } = req.body;
    if (!previousAnalysis || !instructions) return res.status(400).json({ error: 'previousAnalysis et instructions requis' });
    const context = description ? `Description initiale : ${description}\n\n` : '';
    const { photos, extraDocs, docLabels, photoComments } = extractRefineFiles(req);
    const analysis = await refineWithClaude(PROMPTS.reparation, previousAnalysis, instructions, context, photos, extraDocs, photoComments, docLabels);
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    res.json({ success: true, analysis });
  } catch (error) {
    console.error('Erreur refine reparation:', error);
    res.status(500).json({ error: error.message });
  }
});

// Génère des annonces immobilières (LeBonCoin, SeLoger, réseaux) à partir d'une analyse existante
app.post('/api/annonce', aiLimiter, requireAuth, checkAnalysesQuota, async (req, res) => {
  try {
    const { analysis, surface, location, infos } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante pour générer l\'annonce' });

    const context = `Informations du bien :\n- Surface : ${surface || 'non précisée'} m²\n- Localisation : ${location || 'non précisée'}\n${infos ? '- Détails : ' + infos + '\n' : ''}\n\nVoici l'analyse complète du bien réalisée précédemment (utilise-la comme source d'informations) :\n\n${analysis}\n\n`;

    const userPrompt = `${context}\nÀ partir de ces informations, rédige les annonces immobilières selon le format demandé.\n\n${PROMPTS.annonce}`;

    const message = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 4096,
      messages: [{ role: 'user', content: [{ type: 'text', text: userPrompt }] }]
    });
    const annonce = message.content[0].text;
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    res.json({ success: true, annonce });
  } catch (error) {
    console.error('Erreur génération annonce:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/analyze/annonce', aiLimiter, requireAuth, checkCredits, upload.any(), async (req, res) => {
  try {
    const { descriptif, prix_demande, surface, location, annee_construction, prix_m2_reference, documents_notes } = req.body;
    const photos = (req.files || []).filter(f => f.fieldname === 'photos');
    const documentsFiles = (req.files || []).filter(f => f.fieldname === 'documents');
    if (photos.length === 0) return res.status(400).json({ error: 'Ajoutez au moins une photo de l\'annonce' });
    if (photos.length > 20) return res.status(400).json({ error: 'Maximum 20 photos autorisées.' });

    let context = 'DONNÉES CLÉS DU BIEN :\n';
    context += `- Prix demandé : ${prix_demande ? prix_demande + ' €' : 'non précisé par l\'utilisateur'}\n`;
    context += `- Surface habitable : ${surface ? surface + ' m²' : 'non précisée par l\'utilisateur'}\n`;
    context += `- Localisation : ${location || 'non précisée par l\'utilisateur'}\n`;
    context += `- Année de construction : ${annee_construction || 'non précisée par l\'utilisateur'}\n`;
    if (prix_m2_reference) context += `- Prix au m² de référence (secteur) : ${prix_m2_reference} €/m²\n`;
    if (descriptif && descriptif.trim()) context += `\nDESCRIPTIF DE L'ANNONCE (collé par l'utilisateur) :\n${descriptif.trim()}\n`;
    context += `\nUtilise en priorité les données clés ci-dessus (déjà vérifiées) ; complète avec le descriptif si présent.\n`;
    if (documentsFiles.length > 0) context += `\nDes documents sont joints (voir ci-dessous, avant les photos) — identifie toi-même leur nature (DPE ou tout autre diagnostic) et utilise leurs valeurs réelles.\n`;
    if (documents_notes && documents_notes.trim()) context += `\nPrécisions transmises par l'utilisateur sur les documents fournis : ${documents_notes.trim()}\n`;

    const docLabels = documentsFiles.map(() => 'Document fourni — nature à identifier toi-même (DPE ou tout autre diagnostic).');
    const analysis = await analyzeWithClaude(PROMPTS.analyse_annonce, photos, context, documentsFiles, [], docLabels);
    await incrementAnalysesCounter(req.user.id, 'annonce_analyse', req.creditCost || 3);
    res.json({ success: true, analysis, mode: 'analyse_annonce' });
  } catch (error) {
    console.error('Erreur analyse annonce:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/refine/annonce-analyse', aiLimiter, requireAuth, checkCredits, upload.fields([{ name: 'photos', maxCount: 20 }, { name: 'documents', maxCount: 20 }]), async (req, res) => {
  try {
    const { previousAnalysis, instructions, descriptif } = req.body;
    if (!previousAnalysis || !instructions) return res.status(400).json({ error: 'previousAnalysis et instructions requis' });
    const context = descriptif ? `Descriptif de l'annonce :\n${descriptif}\n\n` : '';
    const { photos, extraDocs, docLabels, photoComments } = extractRefineFiles(req);
    const analysis = await refineWithClaude(PROMPTS.analyse_annonce, previousAnalysis, instructions, context, photos, extraDocs, photoComments, docLabels);
    await incrementAnalysesCounter(req.user.id, 'annonce_analyse', req.creditCost || 0);
    res.json({ success: true, analysis });
  } catch (error) {
    console.error('Erreur refine annonce-analyse:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/refine/agent', aiLimiter, requireAuth, checkCredits, upload.fields([{ name: 'photos', maxCount: 30 }, { name: 'documents', maxCount: 20 }, { name: 'devis', maxCount: 20 }]), async (req, res) => {
  try {
    const { previousAnalysis, instructions, surface, location, agence_nom, agent_nom } = req.body;
    if (!previousAnalysis || !instructions) return res.status(400).json({ error: 'previousAnalysis et instructions requis' });
    const context = `Surface : ${surface} m²\nLocalisation : ${location}\nAgence : ${agence_nom}\nAgent : ${agent_nom}\n\n`;
    const { photos, extraDocs, docLabels, photoComments } = extractRefineFiles(req);
    const analysis = await refineWithClaude(PROMPTS.agent, previousAnalysis, instructions, context, photos, extraDocs, photoComments, docLabels);
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    res.json({ success: true, analysis, agence_nom, agent_nom });
  } catch (error) {
    console.error('Erreur refine agent:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/refine/express', aiLimiter, requireAuth, checkCredits, upload.fields([{ name: 'photos', maxCount: 5 }, { name: 'documents', maxCount: 20 }]), async (req, res) => {
  try {
    const { previousAnalysis, instructions, description } = req.body;
    if (!previousAnalysis || !instructions) return res.status(400).json({ error: 'previousAnalysis et instructions requis' });
    const context = description ? `Description initiale : ${description}\n\n` : '';
    const { photos, extraDocs, docLabels, photoComments } = extractRefineFiles(req);
    const analysis = await refineWithClaude(PROMPTS.express, previousAnalysis, instructions, context, photos, extraDocs, photoComments, docLabels);
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    res.json({ success: true, analysis });
  } catch (error) {
    console.error('Erreur refine express:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/refine/marchand', aiLimiter, requireAuth, checkCredits, uploadMarchand.fields([{ name: 'photos', maxCount: 50 }, { name: 'documents', maxCount: 60 }, { name: 'devis', maxCount: 60 }]), async (req, res) => {
  try {
    const { previousAnalysis, instructions, surface, prix_demande, location, nb_lots, annee_construction, mb_societe } = req.body;
    if (!previousAnalysis || !instructions) return res.status(400).json({ error: 'previousAnalysis et instructions requis' });
    const context = `Société MB : ${mb_societe}
Localisation : ${location}
Surface : ${surface} m²
Année construction : ${annee_construction}
Prix demandé : ${prix_demande} €
Nombre de lots : ${nb_lots}

`;
    const { photos, extraDocs, docLabels, photoComments } = extractRefineFiles(req);
    const { analysis: previous, previous: previousSection } = documentCheck.takeDocumentSection(previousAnalysis);
    const newDocuments = (req.files && req.files.documents) || [];
    const [rawAnalysis, facts] = await Promise.all([
      refineWithClaude(PROMPTS.marchand, previous, instructions, context, photos, extraDocs, photoComments, docLabels),
      newDocuments.length ? extractDocumentFacts(newDocuments, docLabels.slice(0, newDocuments.length)) : Promise.resolve(null)
    ]);
    // De nouvelles valeurs remplacent le contrôle précédent ; sinon on le conserve
    // Nouveaux documents : le contrôle ne porte que sur eux (échec compris). Sinon on conserve l'existant
    const habitable = Number(req.body.surface_habitable);
    const checked = newDocuments.length
      ? documentCheck.addDocumentSection(rawAnalysis, facts, {
          surface, lotCount: nb_lots, lots: Number(nb_lots) === 1 && habitable > 0 ? [{ m2: habitable }] : [],
          documentCount: newDocuments.length, afterRefine: true
        })
      : documentCheck.restoreDocumentSection(rawAnalysis, previousSection);
    const { analysis } = guardMerchantReport(checked, { prix_demande });
    await incrementAnalysesCounter(req.user.id, getModeFromReq(req), req.creditCost || 0);
    const frais_notaire_mb_3pct = prix_demande ? Math.round(parseFloat(prix_demande) * 0.03) : null;
    res.json({ success: true, analysis, frais_notaire_mb_3pct });
  } catch (error) {
    console.error('Erreur refine marchand:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// FEEDBACK (avec notification email si négatif)
// ============================================================

app.post('/api/feedback', generalLimiter, async (req, res) => {
  try {
    const { mode, note, probleme, location, userId, userEmail } = req.body;
    
    await pool.query(
      `INSERT INTO feedbacks (mode, note, probleme, location, user_id, user_email) 
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [mode || 'unknown', note || '', probleme || '', location || '', userId || '', userEmail || '']
    );
    
    // Message libre "Un retour ? Une idée ?" (bouton flottant de l'appli) : toujours notifié par e-mail
    if (mode === 'suggestion' && NOTIFICATION_EMAIL && BREVO_API_KEY) {
      const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const message = String(probleme || '').slice(0, 2000);
      sendEmail(
        NOTIFICATION_EMAIL,
        '💡 Nouveau retour testeur sur RénoExpert',
        emailTemplate(
          'Nouveau retour / idée',
          `<p>Un utilisateur vous a envoyé un message depuis l'application :</p>
           <div style="background:#E9F4F2;padding:15px;border-radius:10px;white-space:pre-wrap;">${esc(message)}</div>
           <ul style="padding:15px 0 0;list-style:none;">
             <li><strong>👤 Utilisateur :</strong> ${esc(userEmail || userId || 'anonyme')}</li>
             <li><strong>📍 ${esc(location || 'Écran non précisé')}</strong></li>
             <li><strong>📅 Date :</strong> ${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}</li>
           </ul>
           <p>Tous les retours sont aussi visibles dans /admin/feedbacks.</p>`
        )
      );
    }

    // Notification email si feedback négatif
    if (note === '👎' && NOTIFICATION_EMAIL && BREVO_API_KEY) {
      sendEmail(
        NOTIFICATION_EMAIL,
        '👎 Feedback négatif sur RénoExpert',
        emailTemplate(
          'Feedback négatif reçu',
          `<p>Un utilisateur a signalé un problème :</p>
           <ul style="background: #ffe6e8; padding: 15px; border-radius: 10px; list-style: none;">
             <li><strong>📋 Mode :</strong> ${mode}</li>
             <li><strong>📍 Lieu :</strong> ${location || 'non précisé'}</li>
             <li><strong>👤 Utilisateur :</strong> ${userEmail || userId || 'anonyme'}</li>
             <li><strong>📝 Problème :</strong> ${probleme || 'non précisé'}</li>
             <li><strong>📅 Date :</strong> ${new Date().toLocaleString('fr-FR',{timeZone:'Europe/Paris'})}</li>
           </ul>
           <p>Consulte ton dashboard admin pour voir tous les feedbacks.</p>`
        )
      );
    }
    
    res.json({ success: true });
  } catch (error) {
    console.error('Erreur feedback:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// ROUTES PROJETS (avec auth + limite quota)
// ============================================================

async function compressPhotoBase64(photo) {
  // Accepte soit une string base64 brute, soit un objet { src, comment }
  const isObj = photo && typeof photo === 'object';
  const base64str = isObj ? photo.src : photo;
  try {
    const raw = (base64str || '').replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(raw, 'base64');
    const compressed = await sharp(buffer)
      .resize({ width: 800, withoutEnlargement: true })
      .jpeg({ quality: 70 })
      .toBuffer();
    const newSrc = 'data:image/jpeg;base64,' + compressed.toString('base64');
    return isObj ? { ...photo, src: newSrc } : newSrc;
  } catch {
    return photo;
  }
}

// Génère un titre court et lisible via Claude à partir du contexte du dossier.
// Utilisé quand le client ne fournit pas de titre définitif (cas normal) — repli sur titre_fallback si erreur/timeout.
async function genererTitreIA({ mode, instructions, contextResume, analysisExcerpt }) {
  const prompt = `Tu es un assistant spécialisé dans le bâtiment et l'expérience utilisateur (UX). À partir de la description du diagnostic ou de l'annonce immobilière ci-dessous, génère un titre ultra-court et descriptif (maximum 6 mots).

Règles strictes :
- Ne mets aucune date dans le titre.
- Si c'est une réparation, utilise le format : [Problème/Intervention] - [Élément concerné] (Exemples : Fuite Toiture, Réfection Carrelage Salle de Bain).
- Si c'est une visite/annonce, utilise le format : [Type de bien] - [Ville] (Exemples : Maison - Le Meux, Appartement T3 - Paris).
- Renvoie UNIQUEMENT le titre, sans ponctuation finale, sans guillemets et sans aucun texte d'introduction.

Type d'analyse : ${mode}
${contextResume ? 'Contexte : ' + contextResume : ''}
${instructions ? "Consignes d'affinement demandées : " + instructions : ''}
Extrait du rapport : ${(analysisExcerpt || '').slice(0, 400)}`;
  const resp = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 40,
    messages: [{ role: 'user', content: prompt }]
  });
  const titre = (resp.content[0].text || '').trim().replace(/^["'«]+|["'»]+$/g, '').replace(/\.$/, '');
  if (!titre) throw new Error('Titre vide');
  return titre.slice(0, 80);
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))
  ]);
}

app.post('/api/projets/save', requireAuth, async (req, res) => {
  try {
    let { mode, titre, titre_fallback, instructions, analysis, data, bien_id, parent_id } = req.body;

    if (!mode || !analysis) {
      return res.status(400).json({ error: 'Données manquantes' });
    }

    const bienIdVal = bien_id ? parseInt(bien_id) : null;

    // parent_id pointe désormais toujours vers le parent direct (arbre réel, pas d'aplatissement).
    let parentIdVal = null;
    if (parent_id) {
      const parentCheck = await pool.query(
        'SELECT id FROM projets WHERE id = $1 AND user_email = $2',
        [parseInt(parent_id), req.user.email]
      );
      if (parentCheck.rows.length > 0) parentIdVal = parentCheck.rows[0].id;
    }

    if (data && Array.isArray(data.photos) && data.photos.length > 0) {
      data.photos = await Promise.all(data.photos.map(compressPhotoBase64));
    }

    let titreFinal = (titre || '').trim();
    if (!titreFinal) {
      try {
        const contextResume = (data && (data.location || data.description)) || '';
        titreFinal = await withTimeout(
          genererTitreIA({ mode, instructions, contextResume, analysisExcerpt: analysis }),
          4000
        );
      } catch (e) {
        titreFinal = (titre_fallback || '').trim() || `Projet ${mode}`;
      }
    }

    const result = await pool.query(
      `INSERT INTO projets (user_id, user_email, mode, titre, analysis, data, bien_id, parent_id, instructions)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [req.user.email, req.user.email, mode, titreFinal, analysis, JSON.stringify(data || {}), bienIdVal, parentIdVal, instructions || null]
    );
    
    const countResult = await pool.query(
      'SELECT COUNT(*) FROM projets WHERE user_email = $1',
      [req.user.email]
    );
    
    res.json({
      success: true,
      projet_id: result.rows[0].id,
      total_projets: parseInt(countResult.rows[0].count),
      quota: {
        utilises: parseInt(req.user.nb_analyses || 0),
        limite: req.user.plan === 'illimite' ? null : LIMITE_ANALYSES_GRATUIT,
        illimite: req.user.plan === 'illimite',
        type: 'analyses'
      }
    });
  } catch (error) {
    console.error('Erreur save projet:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/projets/list', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, mode, titre, analysis, data, created_at, bien_id, parent_id, instructions
       FROM projets
       WHERE user_email = $1
       ORDER BY created_at DESC
       LIMIT 100`,
      [req.user.email]
    );

    const liste = result.rows.map(p => ({
      id: p.id.toString(),
      mode: p.mode,
      titre: p.titre,
      created_at: p.created_at,
      bien_id: p.bien_id || null,
      parent_id: p.parent_id ? p.parent_id.toString() : null,
      instructions: p.instructions || null,
      location: (p.data && p.data.location) || '',
      surface: (p.data && p.data.surface) || '',
      visite_type: (p.data && p.data.visite_type) || null,
      preview: (p.analysis || '').replace(/^#+\s*/gm, '').replace(/\*\*/g, '').replace(/\*/g, '').replace(/---+/g, '').replace(/\n{2,}/g, '\n').trim().substring(0, 220)
    }));
    
    res.json({
      success: true,
      total: liste.length,
      projets: liste,
      quota: {
        utilises: parseInt(req.user.nb_analyses || 0),
        limite: req.user.plan === 'illimite' ? null : LIMITE_ANALYSES_GRATUIT,
        illimite: req.user.plan === 'illimite',
        type: 'analyses',
        nb_projets: liste.length
      }
    });
  } catch (error) {
    console.error('Erreur list projets:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/projets/:id', requireAuth, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT * FROM projets WHERE id = $1 AND user_email = $2',
      [req.params.id, req.user.email]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Projet non trouvé' });
    }

    const p = result.rows[0];

    let parent_titre = null;
    if (p.parent_id) {
      const parentRes = await pool.query('SELECT titre FROM projets WHERE id = $1 AND user_email = $2', [p.parent_id, req.user.email]);
      if (parentRes.rows.length > 0) parent_titre = parentRes.rows[0].titre;
    }

    res.json({
      success: true,
      projet: {
        id: p.id.toString(),
        mode: p.mode,
        titre: p.titre,
        analysis: p.analysis,
        data: p.data || {},
        created_at: p.created_at,
        parent_id: p.parent_id ? p.parent_id.toString() : null,
        parent_titre,
        instructions: p.instructions || null
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.patch('/api/projets/:id', requireAuth, async (req, res) => {
  try {
    const { titre } = req.body;
    if (!titre || !titre.trim()) return res.status(400).json({ error: 'Titre manquant' });
    const result = await pool.query(
      'UPDATE projets SET titre = $1, updated_at = NOW() WHERE id = $2 AND user_email = $3 RETURNING id, titre',
      [titre.trim(), req.params.id, req.user.email]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Projet non trouvé' });
    res.json({ success: true, projet: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/projets/:id', requireAuth, async (req, res) => {
  try {
    let { titre, analysis, data } = req.body;

    if (!analysis) {
      return res.status(400).json({ error: 'Données manquantes' });
    }

    if (data && Array.isArray(data.photos) && data.photos.length > 0) {
      data.photos = await Promise.all(data.photos.map(compressPhotoBase64));
    }

    const result = await pool.query(
      `UPDATE projets SET titre = $1, analysis = $2, data = $3, updated_at = NOW()
       WHERE id = $4 AND user_email = $5 RETURNING id`,
      [titre || null, analysis, JSON.stringify(data || {}), req.params.id, req.user.email]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Projet non trouvé' });

    res.json({ success: true, projet_id: result.rows[0].id });
  } catch (error) {
    console.error('Erreur update projet:', error);
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/projets/:id', requireAuth, async (req, res) => {
  try {
    // Supprime aussi tous les descendants (affinements, sous-affinements...) pour éviter des orphelins.
    const result = await pool.query(
      `WITH RECURSIVE descendants AS (
         SELECT id FROM projets WHERE id = $1 AND user_email = $2
         UNION ALL
         SELECT p.id FROM projets p JOIN descendants d ON p.parent_id = d.id
       )
       DELETE FROM projets WHERE id IN (SELECT id FROM descendants) RETURNING id`,
      [req.params.id, req.user.email]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Projet non trouvé' });
    }
    
    const countResult = await pool.query(
      'SELECT COUNT(*) FROM projets WHERE user_email = $1',
      [req.user.email]
    );
    
    res.json({ success: true, remaining: parseInt(countResult.rows[0].count) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// ROUTES PROSPECTS (email "avertir de la sortie") + QUESTIONNAIRE
// ============================================================

// Enregistre un email de prospect (avertir du lancement) : DB + notification admin
// Signale une coupure réseau/proxy côté client pendant une analyse (le serveur ne voit jamais
// ces cas puisque la requête d'analyse n'a pas échoué de son point de vue — utile pour le suivi).
app.post('/api/report-client-error', generalLimiter, async (req, res) => {
  try {
    const { mode, message, userEmail, type } = req.body || {};
    const isTimeout = type === 'timeout';
    if (NOTIFICATION_EMAIL && BREVO_API_KEY) {
      sendEmail(NOTIFICATION_EMAIL, isTimeout
        ? '⏱️ Timeout client pendant une analyse — RénoExpert'
        : '⚠️ Coupure réseau côté client — RénoExpert', emailTemplate(
        isTimeout ? 'Timeout côté client (pas forcément une coupure réseau)' : 'Coupure réseau côté client',
        `<p>${isTimeout
          ? 'Le client a abandonné la requête après expiration du délai côté navigateur. Le serveur a peut-être continué / terminé le traitement normalement.'
          : 'Un utilisateur a rencontré une coupure de connexion pendant une analyse.'}</p>
         <p><strong>Mode :</strong> ${escapeHtml(mode || 'inconnu')}<br>
         <strong>Utilisateur :</strong> ${escapeHtml(userEmail || 'non identifié')}<br>
         <strong>Message navigateur :</strong> ${escapeHtml(message || 'Failed to fetch')}</p>`
      ));
    }
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/prospect', generalLimiter, requireAuth, async (req, res) => {
  try {
    const { email, mode } = req.body;
    const emailClean = (email || req.user.email || '').trim().toLowerCase();
    if (!emailClean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailClean)) {
      return res.status(400).json({ error: 'Email invalide' });
    }
    // Stocker en DB (éviter les doublons exacts email+mode)
    await pool.query(
      `INSERT INTO prospects (email, mode, user_id) VALUES ($1, $2, $3)`,
      [emailClean, mode || null, req.user.id]
    );
    // Notifier l'admin par email
    sendEmail(
      NOTIFICATION_EMAIL,
      '🎯 Nouveau prospect RénoExpert (sortie app)',
      `<p>Un utilisateur souhaite être averti du lancement :</p>
       <ul>
         <li><b>Email :</b> ${emailClean}</li>
         <li><b>Mode utilisé :</b> ${mode || 'non précisé'}</li>
         <li><b>Compte :</b> ${req.user.email}</li>
         <li><b>Date :</b> ${new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' })}</li>
       </ul>`
    ).catch(e => console.error('⚠️ Email prospect admin échec:', e.message));
    res.json({ success: true, message: 'Merci ! Vous serez averti du lancement.' });
  } catch (error) {
    console.error('Erreur prospect:', error);
    res.status(500).json({ error: error.message });
  }
});

// Enregistre les réponses au questionnaire de fin d'analyse : DB + notification admin
app.post('/api/questionnaire', generalLimiter, requireAuth, async (req, res) => {
  try {
    const { mode, utilite, precision_estim, pret_a_payer, prix_juste, amelioration, recommander } = req.body;
    await pool.query(
      `INSERT INTO questionnaires (user_id, user_email, mode, utilite, precision_estim, pret_a_payer, prix_juste, amelioration, recommander)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [req.user.id, req.user.email, mode || null, utilite || null, precision_estim || null,
       pret_a_payer || null, prix_juste || null, amelioration || null, recommander || null]
    );
    // Notifier l'admin
    sendEmail(
      NOTIFICATION_EMAIL,
      '📝 Nouveau questionnaire RénoExpert',
      `<p>Réponse au questionnaire (mode ${mode || '?'}) de ${req.user.email} :</p>
       <ul>
         <li><b>Utilité :</b> ${utilite || '-'}</li>
         <li><b>Précision estimations :</b> ${precision_estim || '-'}</li>
         <li><b>Prêt à payer :</b> ${pret_a_payer || '-'}</li>
         <li><b>Prix juste :</b> ${prix_juste || '-'}</li>
         <li><b>Recommanderait :</b> ${recommander || '-'}</li>
         <li><b>Amélioration :</b> ${amelioration || '-'}</li>
       </ul>`
    ).catch(e => console.error('⚠️ Email questionnaire admin échec:', e.message));
    res.json({ success: true, message: 'Merci pour votre retour !' });
  } catch (error) {
    console.error('Erreur questionnaire:', error);
    res.status(500).json({ error: error.message });
  }
});

// LISTE D'ATTENTE : prospects intéressés par la future version payante.
// Accessible aux utilisateurs connectés ET aux visiteurs (pas de requireAuth ici, on accepte tout
// email valide — l'objectif est de mesurer la demande, pas de filtrer).
app.post('/api/liste-attente', generalLimiter, async (req, res) => {
  try {
    const { email, mode, prix_souhaite, frequence, commentaire } = req.body;
    const emailClean = (email || '').toString().trim().toLowerCase();
    if (!emailClean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailClean)) {
      return res.status(400).json({ error: 'Email invalide.' });
    }
    // Si l'utilisateur est authentifié, on lie le user_id (sinon null)
    let userId = null;
    try {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
      if (token) {
        const u = await pool.query(
          'SELECT id FROM users WHERE session_token = $1 AND session_expires > NOW()',
          [token]
        );
        if (u.rows.length) userId = u.rows[0].id;
      }
    } catch (e) { /* on continue sans user_id */ }

    await pool.query(
      `INSERT INTO liste_attente (user_id, email, mode, prix_souhaite, frequence, commentaire)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId, emailClean, mode || null,
       (prix_souhaite || '').toString().slice(0, 100) || null,
       (frequence || '').toString().slice(0, 100) || null,
       (commentaire || '').toString().slice(0, 1000) || null]
    );
    // Notif admin (utile pour réagir vite à un prospect chaud)
    if (NOTIFICATION_EMAIL) {
      sendEmail(
        NOTIFICATION_EMAIL,
        '⭐ Nouvelle inscription liste d\'attente RénoExpert',
        `<p>Un prospect s'est inscrit à la liste d'attente :</p>
         <ul>
           <li><b>Email :</b> ${emailClean}</li>
           <li><b>Profil/mode :</b> ${mode || '-'}</li>
           <li><b>Prix souhaité :</b> ${prix_souhaite || '-'}</li>
           <li><b>Fréquence d'usage :</b> ${frequence || '-'}</li>
           <li><b>Commentaire :</b> ${commentaire || '-'}</li>
         </ul>`
      ).catch(e => console.error('⚠️ Email liste attente échec:', e.message));
    }
    res.json({ success: true, message: 'Merci ! On vous prévient dès l\'ouverture.' });
  } catch (error) {
    console.error('Erreur liste-attente:', error);
    res.status(500).json({ error: error.message });
  }
});

// Route admin : voir les prospects, questionnaires et liste d'attente
app.get('/api/admin/prospects', refuseUrlToken, requireAuth, async (req, res) => {
  if (req.user.plan !== 'illimite') return res.status(403).json({ error: 'Accès réservé admin' });
  try {
    const prospects = await pool.query('SELECT email, mode, created_at FROM prospects ORDER BY created_at DESC LIMIT 500');
    const questionnaires = await pool.query('SELECT mode, utilite, precision_estim, pret_a_payer, prix_juste, amelioration, recommander, user_email, created_at FROM questionnaires ORDER BY created_at DESC LIMIT 500');
    const liste_attente = await pool.query('SELECT email, mode, prix_souhaite, frequence, commentaire, created_at FROM liste_attente ORDER BY created_at DESC LIMIT 500');
    res.json({ prospects: prospects.rows, questionnaires: questionnaires.rows, liste_attente: liste_attente.rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================================
// PDF ROUTES (avec design pro v3.4)
// ============================================================

// Photo de couverture (data URL base64) → JPEG redimensionné, ou null si illisible
async function decodeCoverPhoto(dataUrl) {
  if (!dataUrl || typeof dataUrl !== 'string' || dataUrl.length > 12 * 1024 * 1024) return null;
  try {
    const buf = Buffer.from(dataUrl.replace(/^data:[^;]+;base64,/, ''), 'base64');
    return await sharp(buf).rotate().resize({ width: 1600, height: 1000, fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
  } catch (e) {
    console.error('Photo de couverture PDF illisible:', e.message);
    return null;
  }
}

app.post('/api/pdf/visite', generalLimiter, requireAuth, async (req, res) => {
  try {
    const { analysis, location, surface, visite_type, loyer_vise, prix_achat, cover_photo } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante' });
    const photo = await decodeCoverPhoto(cover_photo);
    pdfGen.generateVisitePDF({ analysis, location, surface, visite_type, loyer_vise, prix_achat, cover_photo: photo }, res);
  } catch (error) {
    console.error('Erreur PDF visite:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/pdf/reparation', generalLimiter, requireAuth, async (req, res) => {
  try {
    const { analysis, description } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante' });
    pdfGen.generateReparationPDF({ analysis, description }, res);
  } catch (error) {
    console.error('Erreur PDF reparation:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/pdf/annonce-analyse', generalLimiter, requireAuth, async (req, res) => {
  try {
    const { analysis, descriptif } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante' });
    pdfGen.generateReparationPDF({ analysis, description: descriptif || "Analyse d'annonce immobilière", type: 'annonce' }, res);
  } catch (error) {
    console.error('Erreur PDF annonce-analyse:', error);
    res.status(500).json({ error: error.message });
  }
});

// Helper : récupère le branding agence d'un utilisateur + convertit le logo base64 → Buffer
async function fetchUserBranding(userId) {
  try {
    const r = await pool.query(
      'SELECT agence_nom, agence_telephone, agence_adresse, agence_carte_t, agence_agent_nom, agence_logo, agence_email, agence_site FROM users WHERE id = $1',
      [userId]
    );
    if (!r.rows.length) return {};
    const row = r.rows[0];
    const branding = {
      agence_nom: row.agence_nom || null,
      agence_telephone: row.agence_telephone || null,
      agence_adresse: row.agence_adresse || null,
      agence_carte_t: row.agence_carte_t || null,
      agence_agent_nom: row.agence_agent_nom || null,
      agence_email: row.agence_email || null,
      agence_site: row.agence_site || null,
      logo_buffer: null
    };
    if (row.agence_logo) {
      try {
        const b64 = row.agence_logo.replace(/^data:[^;]+;base64,/, '');
        // pdfkit ne lit que PNG/JPEG : on normalise tout logo (WebP, GIF…) en PNG
        branding.logo_buffer = await sharp(Buffer.from(b64, 'base64')).png().toBuffer();
      } catch { branding.logo_buffer = null; /* logo malformé, ignoré */ }
    }
    return branding;
  } catch (err) {
    console.error('fetchUserBranding échec:', err.message);
    return {};
  }
}

app.post('/api/pdf/agent', generalLimiter, requireAuth, async (req, res) => {
  try {
    const { analysis, agence_nom, agent_nom, location, surface, cover_photo } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante' });
    const [branding, photo] = await Promise.all([fetchUserBranding(req.user.id), decodeCoverPhoto(cover_photo)]);
    pdfGen.generateAgentPDF({ analysis, agence_nom, agent_nom, location, surface, branding, cover_photo: photo }, res);
  } catch (error) {
    console.error('Erreur PDF agent:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/pdf/agent-acheteur', generalLimiter, requireAuth, checkCredits, async (req, res) => {
  try {
    const { analysis, agence_nom, agent_nom, location, surface, cover_photo } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante' });
    await deductCredits(req.user.id, req.creditCost || 1);
    const [branding, photo] = await Promise.all([fetchUserBranding(req.user.id), decodeCoverPhoto(cover_photo)]);
    pdfGen.generateAgentAcheteurPDF({ analysis, agence_nom, agent_nom, location, surface, branding, cover_photo: photo }, res);
  } catch (error) {
    console.error('Erreur PDF agent-acheteur:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/pdf/agent-vendeur', generalLimiter, requireAuth, checkCredits, async (req, res) => {
  try {
    const { analysis, agence_nom, agent_nom, location, surface, cover_photo } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante' });
    await deductCredits(req.user.id, req.creditCost || 1);
    const [branding, photo] = await Promise.all([fetchUserBranding(req.user.id), decodeCoverPhoto(cover_photo)]);
    pdfGen.generateAgentVendeurPDF({ analysis, agence_nom, agent_nom, location, surface, branding, cover_photo: photo }, res);
  } catch (error) {
    console.error('Erreur PDF agent-vendeur:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/pdf/avis-valeur', generalLimiter, requireAuth, checkCredits, async (req, res) => {
  try {
    const { analysis, location, surface, prix_m2_agent, bien_id, cover_photo } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante' });
    await deductCredits(req.user.id, req.creditCost || 2);
    const branding = await fetchUserBranding(req.user.id);
    const cp = extraireCodePostal(location);
    const commune = extraireNomCommune(location);
    const dvf = cp ? await getDVFData(cp, commune) : null;
    // Save to history (non-fatal)
    pool.query(
      'INSERT INTO avis_de_valeur (user_id, location, surface, prix_m2_agent, analysis, dvf_snapshot, bien_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [req.user.id, location || null, surface ? parseFloat(surface) : null,
       prix_m2_agent ? parseFloat(prix_m2_agent) : null,
       analysis, dvf ? JSON.stringify(dvf) : null, bien_id ? parseInt(bien_id) : null]
    ).catch(e => console.error('⚠️ Sauvegarde historique avis:', e.message));
    const photo = await decodeCoverPhoto(cover_photo);
    pdfGen.generateAvisValeurPDF({ analysis, location, surface, prix_m2_agent, branding, dvf, cover_photo: photo }, res);
  } catch (err) {
    console.error('Erreur PDF avis-valeur:', err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// Re-génère un PDF depuis l'historique (déjà payé — pas de déduction de crédits)
app.post('/api/pdf/avis-valeur-replay', generalLimiter, requireAuth, async (req, res) => {
  try {
    const { avis_id } = req.body;
    if (!avis_id) return res.status(400).json({ error: 'avis_id manquant' });
    const r = await pool.query(
      'SELECT * FROM avis_de_valeur WHERE id = $1 AND user_id = $2',
      [parseInt(avis_id), req.user.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Avis introuvable' });
    const avis = r.rows[0];
    const branding = await fetchUserBranding(req.user.id);
    pdfGen.generateAvisValeurPDF({
      analysis: avis.analysis,
      location: avis.location,
      surface: avis.surface ? String(avis.surface) : null,
      prix_m2_agent: avis.prix_m2_agent ? String(avis.prix_m2_agent) : null,
      branding,
      dvf: avis.dvf_snapshot || null
    }, res);
  } catch (err) {
    console.error('Erreur PDF avis-valeur-replay:', err);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// Liste des avis de valeur de l'utilisateur
app.get('/api/agent/historique', generalLimiter, requireAuth, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT id, location, surface, prix_m2_agent, created_at FROM avis_de_valeur WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50',
      [req.user.id]
    );
    res.json({ success: true, avis: r.rows });
  } catch (err) {
    console.error('Erreur GET historique:', err);
    res.status(500).json({ error: err.message });
  }
});

// Détail d'un avis (pour duplication)
app.get('/api/agent/historique/:id', generalLimiter, requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'ID invalide' });
    const r = await pool.query(
      'SELECT id, location, surface, prix_m2_agent, analysis, created_at FROM avis_de_valeur WHERE id = $1 AND user_id = $2',
      [id, req.user.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Avis introuvable' });
    res.json({ success: true, avis: r.rows[0] });
  } catch (err) {
    console.error('Erreur GET historique/:id:', err);
    res.status(500).json({ error: err.message });
  }
});

// Suppression d'un avis
app.delete('/api/agent/historique/:id', generalLimiter, requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ error: 'ID invalide' });
    await pool.query(
      'DELETE FROM avis_de_valeur WHERE id = $1 AND user_id = $2',
      [id, req.user.id]
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Erreur DELETE historique:', err);
    res.status(500).json({ error: err.message });
  }
});

// Avis de valeur liés à un bien spécifique
app.get('/api/biens/:id/avis', generalLimiter, requireAuth, async (req, res) => {
  try {
    const bienId = parseInt(req.params.id);
    if (isNaN(bienId)) return res.status(400).json({ error: 'ID invalide' });
    // Vérifie que le bien appartient à l'utilisateur
    const bienCheck = await pool.query('SELECT id FROM biens WHERE id = $1 AND user_id = $2', [bienId, req.user.id]);
    if (!bienCheck.rows.length) return res.status(404).json({ error: 'Bien introuvable' });
    const r = await pool.query(
      'SELECT id, location, surface, prix_m2_agent, created_at FROM avis_de_valeur WHERE bien_id = $1 AND user_id = $2 ORDER BY created_at DESC',
      [bienId, req.user.id]
    );
    res.json({ success: true, avis: r.rows });
  } catch (err) {
    console.error('Erreur GET biens/:id/avis:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/pdf/marchand', generalLimiter, requireAuth, async (req, res) => {
  try {
    const { analysis, mb_societe, location, surface, prix_demande, prix_revente_vise, nb_lots, strategie, cover_photo, use_branding } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante' });
    const cp = extraireCodePostal(location);
    const [branding, photo, dvf] = await Promise.all([
      use_branding === false ? Promise.resolve({}) : fetchUserBranding(req.user.id),
      decodeCoverPhoto(cover_photo),
      cp ? Promise.race([getDVFData(cp, extraireNomCommune(location)), new Promise(r => setTimeout(() => r(null), 8000))]).catch(() => null) : Promise.resolve(null)
    ]);
    pdfGen.generateMarchandPDF({
      analysis, mb_societe, location, surface, prix_demande, prix_revente_vise, nb_lots, strategie,
      branding, cover_photo: photo, dvf
    }, res);
  } catch (error) {
    console.error('Erreur PDF marchand:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

app.post('/api/pdf/express', generalLimiter, requireAuth, async (req, res) => {
  try {
    const { analysis } = req.body;
    if (!analysis) return res.status(400).json({ error: 'Analyse manquante' });
    // Application 100 % gratuite : plus aucun contrôle de crédits
    pdfGen.generateExpressPDF({ analysis }, res);
  } catch (error) {
    console.error('Erreur PDF express:', error);
    if (!res.headersSent) res.status(500).json({ error: error.message });
  }
});

// ============================================================
// DASHBOARD ADMIN
// ============================================================

app.get('/admin/feedbacks', adminAuth.requirePage, async (req, res) => {
  try {
    
    const feedbacksResult = await pool.query('SELECT * FROM feedbacks ORDER BY created_at DESC LIMIT 100');
    const feedbacks = feedbacksResult.rows;
    
    const total = feedbacks.length;
    const positifs = feedbacks.filter(f => f.note === '👍').length;
    const negatifs = feedbacks.filter(f => f.note === '👎').length;
    const satisfaction = total > 0 ? Math.round(((total - negatifs) / total) * 100) : 0;
    
    const usersResult = await pool.query('SELECT COUNT(*) as total FROM users');
    const totalUsers = parseInt(usersResult.rows[0].total);
    
    const projetsResult = await pool.query('SELECT COUNT(*) as total FROM projets');
    const totalProjets = parseInt(projetsResult.rows[0].total);
    
    res.send(`
      <!DOCTYPE html>
      <html><head><meta charset="UTF-8"><title>Admin - RénoExpert</title>
      <style>
        *{margin:0;padding:0;box-sizing:border-box}
        body{font-family:-apple-system,sans-serif;background:#f5f7fb;padding:20px}
        .container{max-width:1200px;margin:0 auto}
        header{background:linear-gradient(135deg,#0066ff,#4d94ff);color:white;padding:30px;border-radius:16px;margin-bottom:24px;box-shadow:0 4px 20px rgba(0,102,255,0.2)}
        h1{font-size:26px;margin-bottom:6px}
        .subtitle{opacity:0.9;font-size:14px}
        .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin-bottom:24px}
        .stat-card{background:white;padding:20px;border-radius:14px;box-shadow:0 2px 10px rgba(0,0,0,0.05);border:1px solid #e8eef7}
        .stat-value{font-size:32px;font-weight:800;color:#0066ff;margin-bottom:4px}
        .stat-label{color:#5e6987;font-size:12px;font-weight:500}
        .section{background:white;padding:24px;border-radius:14px;box-shadow:0 2px 10px rgba(0,0,0,0.05);margin-bottom:20px;border:1px solid #e8eef7}
        h2{font-size:18px;margin-bottom:18px;color:#0a0e27}
        table{width:100%;border-collapse:collapse}
        th{background:#f5f7fb;padding:12px;text-align:left;font-size:12px;color:#5e6987;font-weight:600;border-bottom:2px solid #e8eef7;text-transform:uppercase}
        td{padding:12px;border-bottom:1px solid #f0f3f8;font-size:14px}
        tr:hover{background:#f8faff}
        .note{display:inline-block;padding:4px 10px;border-radius:10px;font-size:16px}
        .note.positif{background:#e6ffec}.note.neutre{background:#fff4e6}.note.negatif{background:#ffe6e8}
        .mode{display:inline-block;padding:3px 10px;border-radius:10px;font-size:11px;font-weight:600;background:#e6f0ff;color:#0052cc}
        .btn{display:inline-block;padding:10px 20px;background:#0066ff;color:white;text-decoration:none;border-radius:10px;font-size:13px;font-weight:600;margin-top:12px;margin-right:8px}
        .btn:hover{background:#0052cc}
        .empty{text-align:center;padding:60px 20px;color:#8b95b0}
        .tabs{display:flex;gap:10px;margin-bottom:20px}
        .tab{padding:10px 20px;background:white;border:1px solid #e8eef7;border-radius:10px;cursor:pointer;font-weight:600;color:#5e6987;text-decoration:none}
        .tab.active{background:#0066ff;color:white;border-color:#0066ff}
      </style></head>
      <body><div class="container">
        <header>
          <h1>📊 Dashboard Admin RénoExpert v3.3</h1>
          <div class="subtitle">Comptes utilisateurs + Notifications activés</div>
        </header>
        
        <div class="stats">
          <div class="stat-card"><div class="stat-value">${totalUsers}</div><div class="stat-label">Utilisateurs inscrits</div></div>
          <div class="stat-card"><div class="stat-value">${totalProjets}</div><div class="stat-label">Projets créés</div></div>
          <div class="stat-card"><div class="stat-value">${total}</div><div class="stat-label">Feedbacks</div></div>
          <div class="stat-card"><div class="stat-value">${satisfaction}%</div><div class="stat-label">Satisfaction</div></div>
          <div class="stat-card"><div class="stat-value">${negatifs}</div><div class="stat-label">À corriger</div></div>
        </div>
        
        <div class="tabs">
          <a href="/admin/feedbacks" class="tab active">📋 Feedbacks</a>
          <a href="/admin/users" class="tab">👥 Utilisateurs</a>
          <a href="/admin/analytics" class="tab">📈 Activité</a>
        </div>
        
        <div class="section">
          <h2>📋 Tous les feedbacks (${total})</h2>
          ${total === 0 ? `<div class="empty">📭 Aucun feedback pour le moment</div>` : `
            <table>
              <thead><tr><th>Date</th><th>Mode</th><th>Note</th><th>Utilisateur</th><th>Lieu</th><th>Problème</th></tr></thead>
              <tbody>
                ${feedbacks.map(f => `
                  <tr>
                    <td>${new Date(f.created_at).toLocaleDateString('fr-FR',{timeZone:'Europe/Paris'})} ${new Date(f.created_at).toLocaleTimeString('fr-FR',{hour:'2-digit',minute:'2-digit',timeZone:'Europe/Paris'})}</td>
                    <td><span class="mode">${escapeHtml(f.mode || 'N/A')}</span></td>
                    <td><span class="note ${f.note === '👍' ? 'positif' : f.note === '👎' ? 'negatif' : 'neutre'}">${escapeHtml(f.note)}</span></td>
                    <td style="font-size:12px;color:#5e6987">${escapeHtml(f.user_email || f.user_id || 'anonyme')}</td>
                    <td>${escapeHtml(f.location || '-')}</td>
                    <td style="font-size:12px;color:#5e6987;max-width:300px">${escapeHtml(f.probleme || '-')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
            <a href="/admin/feedbacks/export" class="btn">📥 Télécharger CSV</a>
          `}
        </div>
      </div></body></html>
    `);
  } catch (error) {
    console.error('Erreur dashboard:', error);
    res.status(500).send('Erreur: ' + error.message);
  }
});

// Page utilisateurs
// ── ADMIN : recharger les crédits d'un utilisateur ──────────────
app.post('/api/admin/credits', adminAuth.requireApi, async (req, res) => {
  try {
    const { email, credits, action } = req.body;
    if (!email || credits === undefined) return res.status(400).json({ error: 'Email et crédits requis' });
    const nb = parseInt(credits);
    if (isNaN(nb) || nb < 0) return res.status(400).json({ error: 'Nombre invalide' });
    let query, params;
    if (action === 'set') {
      query = 'UPDATE users SET credits = $1 WHERE LOWER(email) = LOWER($2) RETURNING id, email, nom, credits';
      params = [nb, email];
    } else {
      // add (défaut)
      query = 'UPDATE users SET credits = credits + $1 WHERE LOWER(email) = LOWER($2) RETURNING id, email, nom, credits';
      params = [nb, email];
    }
    const result = await pool.query(query, params);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Utilisateur introuvable' });
    const u = result.rows[0];
    console.log(`[ADMIN] Crédits mis à jour — ${u.email} : ${u.credits} crédits`);
    res.json({ success: true, email: u.email, nom: u.nom, credits: u.credits });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/admin/users', adminAuth.requirePage, async (req, res) => {
  try {

    const result = await pool.query(`
      SELECT u.id, u.email, u.nom, u.plan, u.created_at, u.last_login,
        COALESCE(u.nb_analyses, 0) AS nb_analyses,
        COALESCE(u.credits, 0) AS credits,
        (SELECT COUNT(*) FROM projets WHERE user_email = u.email) AS nb_projets,
        (SELECT COUNT(*) FROM events e WHERE e.user_id = u.id) AS nb_events,
        (SELECT MAX(GREATEST(s.last_seen_at, COALESCE(s.ended_at, s.last_seen_at)))
           FROM sessions s WHERE s.user_id = u.id) AS derniere_activite,
        (SELECT ROUND(AVG(s.duration_seconds)) FROM sessions s WHERE s.user_id = u.id AND s.duration_seconds IS NOT NULL) AS duree_moy_session
      FROM users u ORDER BY u.created_at DESC
    `);

    const rows = result.rows.map(u => {
      const nbA = parseInt(u.nb_analyses || 0);
      const derniereActivite = u.derniere_activite || u.last_login;
      const dureeMoy = u.duree_moy_session ? Math.round(u.duree_moy_session / 60 * 10) / 10 : null;
      return '<tr'
        + ' data-email="' + escapeHtml(u.email) + '"'
        + ' data-nom="' + escapeHtml(u.nom || '') + '"'
        + ' data-nb_analyses="' + nbA + '"'
        + ' data-nb_projets="' + u.nb_projets + '"'
        + ' data-nb_events="' + (u.nb_events || 0) + '"'
        + ' data-created_at="' + new Date(u.created_at).toISOString() + '"'
        + ' data-last_login="' + (u.last_login ? new Date(u.last_login).toISOString() : '') + '"'
        + ' data-derniere_activite="' + (derniereActivite ? new Date(derniereActivite).toISOString() : '') + '"'
        + ' data-duree_moy="' + (dureeMoy || 0) + '"'
        + '>'
        + '<td><strong>' + escapeHtml(u.email) + '</strong></td>'
        + '<td>' + escapeHtml(u.nom || '-') + '</td>'
        + '<td><span class="quota-ok">' + nbA + '</span></td>'
        + '<td>' + u.nb_projets + '</td>'
        + '<td>' + (u.nb_events || 0) + '</td>'
        + '<td>' + new Date(u.created_at).toLocaleDateString('fr-FR',{timeZone:'Europe/Paris'}) + '</td>'
        + '<td>' + (u.last_login ? new Date(u.last_login).toLocaleDateString('fr-FR',{timeZone:'Europe/Paris'}) : 'Jamais') + '</td>'
        + '<td>' + (derniereActivite ? new Date(derniereActivite).toLocaleString('fr-FR',{timeZone:'Europe/Paris'}) : '-') + '</td>'
        + '<td>' + (dureeMoy ? dureeMoy + ' min' : '-') + '</td>'
        + '</tr>';
    }).join('');

    res.send('<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Admin - Utilisateurs</title>'
      + '<style>*{margin:0;padding:0;box-sizing:border-box}body{font-family:-apple-system,sans-serif;background:#f5f7fb;padding:20px}'
      + '.container{max-width:1300px;margin:0 auto}header{background:linear-gradient(135deg,#1a2f28,#3d7a68);color:white;padding:30px;border-radius:16px;margin-bottom:24px}'
      + 'h1{font-size:26px}h2{font-size:18px;margin-bottom:18px}.section{background:white;padding:24px;border-radius:14px;box-shadow:0 2px 10px rgba(0,0,0,0.05);margin-bottom:20px}'
      + 'table{width:100%;border-collapse:collapse}th{background:#f5f7fb;padding:10px;text-align:left;font-size:11px;color:#5e6987;font-weight:600;border-bottom:2px solid #e8eef7;text-transform:uppercase}'
      + 'td{padding:9px 10px;border-bottom:1px solid #f0f3f8;font-size:13px;vertical-align:middle}tr:hover{background:#f8faff}'
      + '.quota-ok{color:#0aa05a;font-weight:600}'
      + 'th[data-sort]{cursor:pointer;user-select:none}th[data-sort]:hover{color:#3d7a68}'
      + '.tabs{display:flex;gap:10px;margin-bottom:20px}'
      + '.tab{padding:10px 20px;background:white;border:1px solid #e8eef7;border-radius:10px;font-weight:600;color:#5e6987;text-decoration:none}'
      + '.tab.active{background:#3d7a68;color:white;border-color:#3d7a68}'
      + '.toast{position:fixed;bottom:24px;right:24px;background:#1a2f28;color:white;padding:12px 20px;border-radius:10px;font-weight:600;font-size:14px;z-index:9999;display:none}'
      + '</style></head><body><div class="container">'
      + '<header><h1>&#128101; Utilisateurs R&eacute;noExpert</h1><div style="font-size:13px;opacity:.8;margin-top:6px">' + result.rows.length + ' comptes inscrits</div></header>'
      + '<div class="tabs">'
      + '<a href="/admin/feedbacks" class="tab">&#128203; Feedbacks</a>'
      + '<a href="/admin/users" class="tab active">&#128101; Utilisateurs</a>'
      + '<a href="/admin/analytics" class="tab">&#128200; Activité</a>'
      + '</div>'
      + '<div class="section"><h2>Liste des utilisateurs</h2>'
      + '<div id="filtres-users" style="margin-bottom:16px;display:flex;gap:10px;flex-wrap:wrap;">'
      + '<button onclick="filtrerUsers(\'tous\')" style="padding:8px 18px;border-radius:6px;border:none;background:#718096;color:white;font-weight:bold;cursor:pointer;">Tous</button>'
      + '<button onclick="filtrerUsers(\'inactifs\')" style="padding:8px 18px;border-radius:6px;border:none;background:#e53e3e;color:white;font-weight:bold;cursor:pointer;">Non activ&eacute;s (0 analyse)</button>'
      + '<button onclick="filtrerUsers(\'actifs\')" style="padding:8px 18px;border-radius:6px;border:none;background:#38a169;color:white;font-weight:bold;cursor:pointer;">Actifs (&ge; 1 analyse)</button>'
      + '<button onclick="exporterCSV()" style="padding:8px 18px;border-radius:6px;border:none;background:#1B4FD8;color:white;font-weight:bold;cursor:pointer;">Exporter CSV</button>'
      + '<span id="compteur-users" style="line-height:36px;color:#4a5568;font-size:13px;"></span>'
      + '</div>'
      + '<table id="users-table"><thead><tr>'
      + '<th data-sort="email" data-type="string">Email</th>'
      + '<th data-sort="nom" data-type="string">Nom</th>'
      + '<th data-sort="nb_analyses" data-type="number">Analyses lanc&eacute;es</th>'
      + '<th data-sort="nb_projets" data-type="number">Projets sauvegard&eacute;s</th>'
      + '<th data-sort="nb_events" data-type="number">&Eacute;v&eacute;nements</th>'
      + '<th data-sort="created_at" data-type="date">Inscrit</th>'
      + '<th data-sort="last_login" data-type="date">Derni&egrave;re co.</th>'
      + '<th data-sort="derniere_activite" data-type="date">Derni&egrave;re activit&eacute;</th>'
      + '<th data-sort="duree_moy" data-type="number">Dur&eacute;e moy. session</th>'
      + '</tr></thead>'
      + '<tbody>' + rows + '</tbody></table></div></div>'
      + '<div class="toast" id="toast"></div>'
      + '<script>async function recharger(email,userId){'
      + 'const action=document.getElementById("action-"+userId).value;'
      + 'const nb=parseInt(document.getElementById("nb-"+userId).value);'
      + 'if(isNaN(nb))return;'
      + 'try{const r=await fetch("/api/admin/credits",{method:"POST",headers:{"Content-Type":"application/json"},'
      + 'body:JSON.stringify({email,credits:nb,action})});'
      + 'const d=await r.json();'
      + 'if(d.success){const b=document.getElementById("credits-"+userId);'
      + 'if(b){b.textContent=d.credits+" cr.";b.className="credits-badge "+(d.credits>0?"credits-ok":"credits-zero");}'
      + 'const t=document.getElementById("toast");t.textContent="OK "+d.email+" -> "+d.credits+" credits";'
      + 't.style.display="block";setTimeout(()=>{t.style.display="none";},3000);}'
      + 'else alert("Erreur: "+d.error);}'
      + 'catch(e){alert("Erreur reseau");}}'
      + 'function filtrerUsers(filtre){'
      + 'const lignes=document.querySelectorAll("table tbody tr");'
      + 'let compteur=0;'
      + 'lignes.forEach(ligne=>{'
      + 'const celluleAnalyses=ligne.cells[2];'
      + 'if(!celluleAnalyses)return;'
      + 'const nb=parseInt(celluleAnalyses.textContent.trim())||0;'
      + 'let afficher=true;'
      + 'if(filtre==="inactifs")afficher=(nb===0);'
      + 'if(filtre==="actifs")afficher=(nb>=1);'
      + 'ligne.style.display=afficher?"":"none";'
      + 'if(afficher)compteur++;'
      + '});'
      + 'const el=document.getElementById("compteur-users");'
      + 'if(el)el.textContent=compteur+" utilisateur(s) affiché(s)";'
      + 'document.querySelectorAll("#filtres-users button").forEach(b=>{b.style.opacity="0.5";});'
      + 'event.target.style.opacity="1";}'
      + 'function exporterCSV(){'
      + 'const lignes=document.querySelectorAll("table tbody tr");'
      + 'const esc=function(v){return "\\""+String(v==null?"":v).replace(/"/g,"\\"\\"")+"\\"";};'
      + 'const entetes=Array.from(document.querySelectorAll("#users-table thead th")).map(function(th){return th.textContent.replace(/ [\\u25B2\\u25BC]$/,"").trim();});'
      + 'let csv=entetes.map(esc).join(";")+"\\r\\n";'
      + 'lignes.forEach(ligne=>{'
      + 'if(ligne.style.display==="none")return;'
      + 'csv+=Array.from(ligne.cells).map(function(c){return esc(c.textContent.trim());}).join(";")+"\\r\\n";'
      + '});'
      + 'const blob=new Blob(["\\uFEFF"+csv],{type:"text/csv;charset=utf-8"});'
      + 'const url=URL.createObjectURL(blob);'
      + 'const a=document.createElement("a");'
      + 'a.href=url;a.download="renoexpert_clients.csv";a.click();}'
      + 'document.querySelectorAll("#users-table th[data-sort]").forEach(function(th){'
      + 'th.addEventListener("click",function(){'
      + 'const key=th.dataset.sort;const type=th.dataset.type;'
      + 'const asc=th.dataset.dir!=="asc";'
      + 'document.querySelectorAll("#users-table th").forEach(function(h){delete h.dataset.dir;h.textContent=h.textContent.replace(/ [\\u25B2\\u25BC]$/,"");});'
      + 'th.dataset.dir=asc?"asc":"desc";'
      + 'const tbody=document.querySelector("#users-table tbody");'
      + 'const rows=Array.from(tbody.querySelectorAll("tr"));'
      + 'rows.sort(function(a,b){'
      + 'let va=a.dataset[key]||"";let vb=b.dataset[key]||"";'
      + 'if(type==="number"){va=parseFloat(va)||0;vb=parseFloat(vb)||0;}'
      + 'else if(type==="date"){va=va?new Date(va).getTime():0;vb=vb?new Date(vb).getTime():0;}'
      + 'if(va<vb)return asc?-1:1;if(va>vb)return asc?1:-1;return 0;});'
      + 'rows.forEach(function(r){tbody.appendChild(r);});'
      + 'th.textContent=th.textContent+(asc?" \\u25B2":" \\u25BC");'
      + '});});'
      + '</script></body></html>');
  } catch (error) {
    res.status(500).send('Erreur: ' + error.message);
  }
});

// SUIVI D'ACTIVITÉ — vue admin (preuve d'engagement bêta-testeurs pour Google Play Console)
app.get('/admin/analytics', adminAuth.requirePage, async (req, res) => {
  try {

    const totalSessions = await pool.query('SELECT COUNT(*) as total FROM user_sessions');
    const totalActions = await pool.query('SELECT COUNT(*) as total FROM user_activity_logs');
    const sessions24h = await pool.query(`SELECT COUNT(DISTINCT user_id) as total FROM user_sessions WHERE created_at > NOW() - INTERVAL '24 hours'`);
    const sessions7j = await pool.query(`SELECT COUNT(DISTINCT user_id) as total FROM user_sessions WHERE created_at > NOW() - INTERVAL '7 days'`);

    // Engagement par utilisateur : nb connexions + nb actions + dernière activité
    const parUtilisateur = await pool.query(`
      SELECT u.email,
             COUNT(DISTINCT s.id) as nb_sessions,
             COUNT(DISTINCT l.id) as nb_actions,
             GREATEST(MAX(s.created_at), MAX(l.created_at)) as derniere_activite
      FROM users u
      LEFT JOIN user_sessions s ON s.user_id = u.id
      LEFT JOIN user_activity_logs l ON l.user_id = u.id
      GROUP BY u.email
      HAVING COUNT(DISTINCT s.id) > 0 OR COUNT(DISTINCT l.id) > 0
      ORDER BY derniere_activite DESC
    `);

    const recentLogs = await pool.query(`
      SELECT u.email, l.action_name, l.details, l.created_at
      FROM user_activity_logs l
      JOIN users u ON u.id = l.user_id
      ORDER BY l.created_at DESC LIMIT 150
    `);

    const recentSessions = await pool.query(`
      SELECT u.email, s.user_agent, s.created_at
      FROM user_sessions s
      JOIN users u ON u.id = s.user_id
      ORDER BY s.created_at DESC LIMIT 100
    `);

    res.send(`
      <!DOCTYPE html>
      <html><head><meta charset="UTF-8"><title>Admin - Activité - RénoExpert</title>
      <style>
        *{margin:0;padding:0;box-sizing:border-box}
        body{font-family:-apple-system,sans-serif;background:#f5f7fb;padding:20px}
        .container{max-width:1200px;margin:0 auto}
        header{background:linear-gradient(135deg,#0066ff,#4d94ff);color:white;padding:30px;border-radius:16px;margin-bottom:24px;box-shadow:0 4px 20px rgba(0,102,255,0.2)}
        h1{font-size:26px;margin-bottom:6px}
        .subtitle{opacity:0.9;font-size:14px}
        .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:14px;margin-bottom:24px}
        .stat-card{background:white;padding:20px;border-radius:14px;box-shadow:0 2px 10px rgba(0,0,0,0.05);border:1px solid #e8eef7}
        .stat-value{font-size:32px;font-weight:800;color:#0066ff;margin-bottom:4px}
        .stat-label{color:#5e6987;font-size:12px;font-weight:500}
        .section{background:white;padding:24px;border-radius:14px;box-shadow:0 2px 10px rgba(0,0,0,0.05);margin-bottom:20px;border:1px solid #e8eef7}
        h2{font-size:18px;margin-bottom:18px;color:#0a0e27}
        table{width:100%;border-collapse:collapse}
        th{background:#f5f7fb;padding:12px;text-align:left;font-size:12px;color:#5e6987;font-weight:600;border-bottom:2px solid #e8eef7;text-transform:uppercase}
        td{padding:12px;border-bottom:1px solid #f0f3f8;font-size:14px;word-break:break-word}
        tr:hover{background:#f8faff}
        .mode{display:inline-block;padding:3px 10px;border-radius:10px;font-size:11px;font-weight:600;background:#e6f0ff;color:#0052cc}
        .empty{text-align:center;padding:60px 20px;color:#8b95b0}
        .tabs{display:flex;gap:10px;margin-bottom:20px;flex-wrap:wrap}
        .tab{padding:10px 20px;background:white;border:1px solid #e8eef7;border-radius:10px;cursor:pointer;font-weight:600;color:#5e6987;text-decoration:none}
        .tab.active{background:#0066ff;color:white;border-color:#0066ff}
        .scroll{max-height:500px;overflow-y:auto}
        .details{font-size:12px;color:#8b95b0}
      </style></head>
      <body><div class="container">
        <header>
          <h1>📈 Suivi d'activité RénoExpert</h1>
          <div class="subtitle">Connexions et actions des bêta-testeurs — preuve d'engagement Google Play Console</div>
        </header>

        <div class="tabs">
          <a href="/admin/feedbacks" class="tab">📋 Feedbacks</a>
          <a href="/admin/users" class="tab">👥 Utilisateurs</a>
          <a href="/admin/analytics" class="tab active">📈 Activité</a>
        </div>

        <div class="stats">
          <div class="stat-card"><div class="stat-value">${totalSessions.rows[0].total}</div><div class="stat-label">Connexions totales</div></div>
          <div class="stat-card"><div class="stat-value">${sessions24h.rows[0].total}</div><div class="stat-label">Testeurs actifs (24h)</div></div>
          <div class="stat-card"><div class="stat-value">${sessions7j.rows[0].total}</div><div class="stat-label">Testeurs actifs (7j)</div></div>
          <div class="stat-card"><div class="stat-value">${totalActions.rows[0].total}</div><div class="stat-label">Actions enregistrées</div></div>
        </div>

        <div class="section">
          <h2>👤 Engagement par testeur (${parUtilisateur.rows.length})</h2>
          ${parUtilisateur.rows.length === 0 ? '<div class="empty">Aucune activité enregistrée pour le moment</div>' : `
          <div class="scroll"><table>
            <thead><tr><th>Email</th><th>Connexions</th><th>Actions</th><th>Dernière activité</th></tr></thead>
            <tbody>
              ${parUtilisateur.rows.map(u => `
                <tr>
                  <td>${u.email}</td>
                  <td>${u.nb_sessions}</td>
                  <td>${u.nb_actions}</td>
                  <td>${u.derniere_activite ? new Date(u.derniere_activite).toLocaleString('fr-FR',{timeZone:'Europe/Paris'}) : '—'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table></div>
          `}
        </div>

        <div class="section">
          <h2>🕒 Dernières connexions (${recentSessions.rows.length})</h2>
          ${recentSessions.rows.length === 0 ? '<div class="empty">Aucune connexion enregistrée</div>' : `
          <div class="scroll"><table>
            <thead><tr><th>Email</th><th>Date</th><th>Appareil</th></tr></thead>
            <tbody>
              ${recentSessions.rows.map(s => `
                <tr>
                  <td>${s.email}</td>
                  <td>${new Date(s.created_at).toLocaleString('fr-FR',{timeZone:'Europe/Paris'})}</td>
                  <td class="details">${(s.user_agent || '—').slice(0, 90)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table></div>
          `}
        </div>

        <div class="section">
          <h2>📋 Dernières actions (${recentLogs.rows.length})</h2>
          ${recentLogs.rows.length === 0 ? '<div class="empty">Aucune action enregistrée</div>' : `
          <div class="scroll"><table>
            <thead><tr><th>Email</th><th>Action</th><th>Détails</th><th>Date</th></tr></thead>
            <tbody>
              ${recentLogs.rows.map(l => `
                <tr>
                  <td>${l.email}</td>
                  <td><span class="mode">${l.action_name}</span></td>
                  <td class="details">${l.details ? JSON.stringify(l.details) : '—'}</td>
                  <td>${new Date(l.created_at).toLocaleString('fr-FR',{timeZone:'Europe/Paris'})}</td>
                </tr>
              `).join('')}
            </tbody>
          </table></div>
          `}
        </div>
      </div></body></html>
    `);
  } catch (error) {
    console.error('Erreur admin analytics:', error);
    res.status(500).send('Erreur: ' + error.message);
  }
});

app.get('/admin/feedbacks/export', adminAuth.requirePage, async (req, res) => {
  try {
    
    const result = await pool.query('SELECT * FROM feedbacks ORDER BY created_at DESC');
    let csv = 'Date,Heure,Mode,Note,Email,Localisation,Probleme\n';
    result.rows.forEach(f => {
      const d = new Date(f.created_at);
      csv += `${d.toLocaleDateString('fr-FR',{timeZone:'Europe/Paris'})},${d.toLocaleTimeString('fr-FR',{timeZone:'Europe/Paris'})},${f.mode || ''},${f.note},${f.user_email || ''},${f.location || ''},"${(f.probleme || '').replace(/"/g, '""')}"\n`;
    });
    
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="feedbacks-renoexpert.csv"');
    res.send('\uFEFF' + csv);
  } catch (error) {
    res.status(500).send('Erreur: ' + error.message);
  }
});

// ============================================================
// SAUVEGARDE AUTOMATIQUE DE LA BASE
// ============================================================
// Exporte toutes les données importantes en JSON.
// - Endpoint manuel : GET /admin/backup (connexion admin ou en-tête Authorization)
// - Backup auto quotidien envoyé par email (pièce jointe)

// Génère un objet JSON avec toutes les tables (sauf les mots de passe en clair, déjà hashés)
// includePhotos = false : version LÉGÈRE (sans les photos base64) pour l'email (limite 20MB Brevo)
// includePhotos = true : version COMPLÈTE (avec photos) pour le téléchargement manuel
async function generateBackup(includePhotos = true) {
  const backup = {
    meta: {
      app: 'RénoExpert',
      generated_at: new Date().toISOString(),
      version: 'v3.16',
      photos_incluses: includePhotos
    },
    users: [],
    projets: [],
    feedbacks: []
  };

  // Users (on inclut le hash du mot de passe pour pouvoir restaurer les comptes,
  // mais PAS le mot de passe en clair qui n'existe nulle part de toute façon)
  const users = await pool.query(
    'SELECT id, email, nom, plan, nb_analyses, created_at, last_login FROM users ORDER BY id'
  );
  backup.users = users.rows;

  // Projets (le travail des agents : le plus important à ne pas perdre)
  const projets = await pool.query(
    'SELECT id, user_email, mode, titre, analysis, data, created_at FROM projets ORDER BY id'
  );

  if (includePhotos) {
    // Version complète : on garde tout (y compris photos base64)
    backup.projets = projets.rows;
  } else {
    // Version légère : on retire les photos base64 du champ data (trop lourdes pour l'email)
    backup.projets = projets.rows.map(p => {
      let data = p.data;
      if (data && typeof data === 'object' && data.photos) {
        const nbPhotos = Array.isArray(data.photos) ? data.photos.length : 0;
        // On remplace le tableau de photos par juste leur nombre (info conservée, poids retiré)
        data = { ...data, photos: undefined, _photos_count: nbPhotos, _photos_note: 'Photos exclues de la sauvegarde email (trop lourdes). Utilisez le backup manuel complet pour les récupérer.' };
      }
      return { ...p, data };
    });
  }

  // Feedbacks
  const feedbacks = await pool.query(
    'SELECT id, mode, note, probleme, location, user_email, created_at FROM feedbacks ORDER BY id'
  );
  backup.feedbacks = feedbacks.rows;

  backup.meta.counts = {
    users: backup.users.length,
    projets: backup.projets.length,
    feedbacks: backup.feedbacks.length
  };

  return backup;
}

// Envoie un email avec le backup JSON en pièce jointe (via Brevo)
async function sendBackupEmail(backup) {
  if (!BREVO_API_KEY) {
    console.log('⚠️ BREVO_API_KEY non configurée, backup email non envoyé');
    return false;
  }
  if (!NOTIFICATION_EMAIL) {
    console.log('⚠️ NOTIFICATION_EMAIL non configuré, backup email non envoyé');
    return false;
  }

  const dateStr = new Date().toISOString().split('T')[0];
  const jsonContent = JSON.stringify(backup, null, 2);
  const base64Content = Buffer.from(jsonContent, 'utf-8').toString('base64');
  const c = backup.meta.counts;

  // Protection : si malgré tout le backup dépasse ~18 Mo, on n'envoie pas la pièce jointe
  // (limite Brevo = 20 Mo, on garde une marge de sécurité)
  const sizeMB = Buffer.byteLength(base64Content, 'utf-8') / (1024 * 1024);
  const tropGros = sizeMB > 18;

  const htmlContent = `
    <div style="font-family: -apple-system, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px;">
      <h2 style="color: #0F1F3D;">💾 Sauvegarde RénoExpert du ${dateStr}</h2>
      <p style="color: #5e6987; font-size: 14px; line-height: 1.6;">
        Voici la sauvegarde automatique de votre base de données${tropGros ? '' : ', en pièce jointe (format JSON)'}.
        ${backup.meta.photos_incluses ? '' : '<br><em>(Photos exclues pour respecter la limite de taille des emails. Pour une sauvegarde complète avec photos, utilisez le téléchargement manuel.)</em>'}
      </p>
      <div style="background: #f5f7fb; border-radius: 10px; padding: 16px; margin: 16px 0;">
        <strong style="color: #0F1F3D;">Contenu :</strong><br>
        👤 ${c.users} utilisateur(s)<br>
        📁 ${c.projets} projet(s) sauvegardé(s)<br>
        💬 ${c.feedbacks} feedback(s)
      </div>
      ${tropGros ? `<p style="background:#fff3e0;color:#c2410c;padding:12px;border-radius:8px;font-size:13px;">⚠️ La sauvegarde dépasse la taille maximale d'un email (${sizeMB.toFixed(1)} Mo). Téléchargez-la manuellement via le lien admin de sauvegarde.</p>` : ''}
      <p style="color: #97a3bd; font-size: 12px; line-height: 1.5;">
        🛡️ Conservez cet email. En cas de panne de Railway, ce fichier permet de restaurer vos données.<br>
        Cette sauvegarde est générée automatiquement chaque nuit.<br>
        ℹ️ Le fichier joint est au format .txt (contenu JSON) — vous pouvez l'ouvrir avec n'importe quel éditeur de texte.
      </p>
    </div>
  `;

  try {
    const emailBody = {
      sender: { name: 'RénoExpert Backup', email: 'baglieriyoann@gmail.com' },
      to: [{ email: NOTIFICATION_EMAIL }],
      subject: `💾 Sauvegarde RénoExpert - ${dateStr}`,
      htmlContent
    };
    // On joint le fichier seulement s'il n'est pas trop gros
    if (!tropGros) {
      emailBody.attachment = [{
        content: base64Content,
        name: `renoexpert-backup-${dateStr}.txt`
      }];
    }

    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'api-key': BREVO_API_KEY,
        'content-type': 'application/json'
      },
      body: JSON.stringify(emailBody)
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error('❌ Erreur envoi backup email:', errorText);
      return false;
    }
    console.log(`✅ Backup email envoyé à ${NOTIFICATION_EMAIL} (${c.users} users, ${c.projets} projets, ${sizeMB.toFixed(1)} Mo${tropGros ? ' — pièce jointe omise car trop lourde' : ''})`);
    return true;
  } catch (err) {
    console.error('❌ Erreur envoi backup email:', err.message);
    return false;
  }
}

// GET/POST /api/admin/prix-caps — gestion des caps de prix par commune (admin)
app.get('/api/admin/prix-caps', adminAuth.requireApi, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM prix_caps_commune ORDER BY code_insee, type_bien');
    res.json({ success: true, caps: r.rows });
  } catch (err) { res.json({ success: false, error: err.message }); }
});

app.post('/api/admin/prix-caps', express.json(), adminAuth.requireApi, async (req, res) => {
  const { code_insee, type_bien, plancher, plafond } = req.body;
  if (!code_insee || !type_bien) return res.json({ success: false, error: 'code_insee et type_bien requis' });
  try {
    await pool.query(
      `INSERT INTO prix_caps_commune(code_insee, type_bien, plancher, plafond, updated_at)
       VALUES($1,$2,$3,$4,NOW())
       ON CONFLICT(code_insee, type_bien) DO UPDATE SET plancher=$3, plafond=$4, updated_at=NOW()`,
      [code_insee, type_bien, plancher || null, plafond || null]
    );
    dvfCache.delete(code_insee); // invalide le cache pour cette commune
    res.json({ success: true });
  } catch (err) { res.json({ success: false, error: err.message }); }
});

// Endpoint de téléchargement manuel du backup (protégé par ADMIN_TOKEN)
app.get('/admin/backup', adminAuth.requirePage, async (req, res) => {
  try {
    const backup = await generateBackup(true); // version COMPLÈTE avec photos
    const dateStr = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="renoexpert-backup-${dateStr}.json"`);
    res.send(JSON.stringify(backup, null, 2));
  } catch (error) {
    console.error('Erreur backup manuel:', error);
    res.status(500).json({ error: error.message });
  }
});

// Endpoint pour déclencher manuellement un backup PAR EMAIL (protégé par ADMIN_TOKEN)
// Une action qui envoie, modifie ou supprime n'est jamais déclenchée par un simple GET
const actionPage = (action, label, warning) => `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${label}</title>
<style>body{font-family:Arial,sans-serif;max-width:520px;margin:60px auto;padding:0 16px}button{padding:12px 20px;border:0;border-radius:8px;background:#c0392b;color:#fff;font-weight:700;cursor:pointer}</style></head>
<body><h1>${label}</h1><p>${warning}</p><form method="POST" action="${action}"><button>Confirmer</button></form><p><a href="/admin/maintenance">← Retour</a></p></body></html>`;
const ADMIN_ACTIONS = {
  '/admin/backup/email': ['Envoyer la sauvegarde par e-mail', 'Un export de la base sera envoyé à l’adresse de notification.'],
  '/admin/maintenance/run': ['Lancer le nettoyage de la base', 'Réécrit les analyses, lance VACUUM FULL et supprime les demandes de mot de passe expirées.'],
  '/admin/maintenance/clean-old-projects': ['Supprimer les vieux projets', 'Supprime définitivement les projets de plus de 6 mois sans bien associé.'],
  '/admin/maintenance/fix-toast': ['Nettoyer le TOAST', 'Réécrit toutes les analyses puis lance VACUUM FULL.'],
  '/admin/maintenance/rebuild-projets': ['Reconstruire la table projets', 'Vide la table projets puis réinsère les lignes. Faites une sauvegarde avant.']
};
for (const [path, [label, warning]] of Object.entries(ADMIN_ACTIONS)) {
  app.get(path, adminAuth.requirePage, (req, res) => res.send(actionPage(path, label, warning)));
}

app.post('/admin/backup/email', adminAuth.requirePage, async (req, res) => {
  try {
    const backup = await generateBackup(false); // version LÉGÈRE sans photos (email)
    const sent = await sendBackupEmail(backup);
    if (sent) {
      res.json({ success: true, message: `Backup envoyé à ${NOTIFICATION_EMAIL}`, counts: backup.meta.counts });
    } else {
      res.status(500).json({ error: 'Échec envoi email (vérifiez BREVO_API_KEY et NOTIFICATION_EMAIL)' });
    }
  } catch (error) {
    console.error('Erreur backup email manuel:', error);
    res.status(500).json({ error: error.message });
  }
});

// Scheduler : backup automatique quotidien
// On vérifie toutes les heures s'il est temps de faire le backup (cible : ~3h du matin).
let lastBackupDate = null;
async function checkAndRunDailyBackup() {
  try {
    const now = new Date();
    const hour = now.getHours();
    const today = now.toISOString().split('T')[0];

    // Déclenche entre 3h et 4h du matin, une seule fois par jour
    if (hour === 3 && lastBackupDate !== today) {
      lastBackupDate = today;
      console.log('🕒 Déclenchement du backup quotidien automatique...');
      const backup = await generateBackup(false); // version LÉGÈRE sans photos (email)
      await sendBackupEmail(backup);
    }
  } catch (err) {
    console.error('❌ Erreur backup auto:', err.message);
  }
}
// Vérifie toutes les heures
setInterval(checkAndRunDailyBackup, 60 * 60 * 1000);
// Vérifie aussi une fois au démarrage (au cas où le serveur redémarre à 3h)
setTimeout(checkAndRunDailyBackup, 30 * 1000);

// ============================================================
// MAINTENANCE BASE DE DONNÉES (admin uniquement)
// ============================================================

// Statistiques en lecture seule
app.get('/admin/maintenance', adminAuth.requirePage, async (req, res) => {
  try {
    const counts = await pool.query(`SELECT (SELECT COUNT(*) FROM users) AS nb_users, (SELECT COUNT(*) FROM projets) AS nb_projets`);
    const links = Object.entries(ADMIN_ACTIONS).map(([path, [label]]) => `<li><a href="${path}">${label}</a></li>`).join('');
    res.send(`<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><title>Maintenance</title></head><body style="font-family:Arial,sans-serif;max-width:640px;margin:40px auto">
    <h1>Maintenance RénoExpert</h1><p>Utilisateurs : <strong>${counts.rows[0].nb_users}</strong> · Projets : <strong>${counts.rows[0].nb_projets}</strong></p>
    <p>Aucune action n’est lancée en ouvrant une page : chacune demande une confirmation.</p><ul>${links}</ul></body></html>`);
  } catch (error) {
    console.error('Erreur maintenance:', error);
    res.status(500).send('Erreur : ' + error.message);
  }
});

app.post('/admin/maintenance/run', adminAuth.requirePage, async (req, res) => {
  try {
    // 1. Taille de chaque table
    const sizes = await pool.query(`
      SELECT relname AS table,
        pg_size_pretty(pg_total_relation_size(relid)) AS taille_totale,
        pg_size_pretty(pg_relation_size(relid)) AS taille_données,
        pg_total_relation_size(relid) AS bytes
      FROM pg_catalog.pg_statio_user_tables
      ORDER BY pg_total_relation_size(relid) DESC
    `);

    // 2. Compteurs utiles
    const counts = await pool.query(`
      SELECT
        (SELECT COUNT(*) FROM users) AS nb_users,
        (SELECT COUNT(*) FROM projets) AS nb_projets,
        (SELECT pg_size_pretty(SUM(length(analysis::text))) FROM projets WHERE analysis IS NOT NULL) AS taille_analyses,
        (SELECT COUNT(*) FROM projets WHERE created_at < NOW() - INTERVAL '6 months') AS projets_vieux_6mois,
        (SELECT COUNT(*) FROM password_resets WHERE used = TRUE OR expires_at < NOW()) AS resets_expires
    `);

    // 3. Réécriture du TOAST de projets pour forcer le nettoyage
    await pool.query('UPDATE projets SET analysis = analysis');

    // 4. VACUUM FULL (hors transaction — connexion dédiée)
    const vacuumClient = await pool.connect();
    try {
      await vacuumClient.query('VACUUM FULL ANALYZE');
    } finally {
      vacuumClient.release();
    }

    // 4. Supprimer les tokens reset expirés ou déjà utilisés
    const cleanReset = await pool.query(
      'DELETE FROM password_resets WHERE used = TRUE OR expires_at < NOW()'
    );

    // 5. Taille APRÈS vacuum
    const sizesAfter = await pool.query(`
      SELECT pg_size_pretty(SUM(pg_total_relation_size(relid))) AS total_apres
      FROM pg_catalog.pg_statio_user_tables
    `);

    const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
    <style>body{font-family:Arial,sans-serif;max-width:900px;margin:40px auto;background:#f5f7fb}
    h1{color:#3d7a68}h2{color:#2d5e50;margin-top:30px}
    table{width:100%;border-collapse:collapse;background:white;border-radius:10px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.1)}
    th{background:#3d7a68;color:white;padding:10px 14px;text-align:left}
    td{padding:9px 14px;border-bottom:1px solid #e8f0e8}
    tr:last-child td{border-bottom:none}
    .card{background:white;border-radius:10px;padding:20px;margin:16px 0;box-shadow:0 2px 8px rgba(0,0,0,.1)}
    .ok{color:#2d7a50;font-weight:700}.warn{color:#b07030;font-weight:700}
    </style></head><body>
    <h1>🛠️ Maintenance RénoExpert</h1>
    <div class="card">
      <h2>📊 Statistiques</h2>
      <p>👥 Utilisateurs : <strong>${counts.rows[0].nb_users}</strong></p>
      <p>📁 Projets sauvegardés : <strong>${counts.rows[0].nb_projets}</strong></p>
      <p>📝 Taille totale des analyses : <strong>${counts.rows[0].taille_analyses || '0'}</strong></p>
      <p>🗓️ Projets de plus de 6 mois : <strong class="warn">${counts.rows[0].projets_vieux_6mois}</strong></p>
      <p>🔑 Tokens reset nettoyés : <strong class="ok">${cleanReset.rowCount}</strong></p>
    </div>
    <div class="card">
      <h2>✅ VACUUM FULL exécuté</h2>
      <p>Espace récupéré. Taille totale après nettoyage : <strong class="ok">${sizesAfter.rows[0].total_apres}</strong></p>
    </div>
    <div class="card">
      <h2>📦 Taille par table</h2>
      <table><thead><tr><th>Table</th><th>Taille données</th><th>Total (avec index)</th></tr></thead><tbody>
      ${sizes.rows.map(r => `<tr><td>${r.table}</td><td>${r['taille_données']}</td><td>${r.taille_totale}</td></tr>`).join('')}
      </tbody></table>
    </div>
    <div class="card">
      <h2>🗑️ Nettoyage optionnel</h2>
      <p>Si tu veux supprimer les projets de plus de 6 mois (sans bien associé), clique :</p>
      <a href="/admin/maintenance/clean-old-projects"
         style="display:inline-block;padding:10px 20px;background:#c0392b;color:white;border-radius:8px;text-decoration:none;font-weight:700">
        🗑️ Supprimer projets +6 mois sans bien
      </a>
    </div>
    </body></html>`;

    res.send(html);
  } catch (error) {
    console.error('Erreur maintenance:', error);
    res.status(500).send('Erreur : ' + error.message);
  }
});

app.post('/admin/maintenance/clean-old-projects', adminAuth.requirePage, async (req, res) => {
  try {
    const result = await pool.query(
      'DELETE FROM projets WHERE created_at < NOW() - INTERVAL \'6 months\' AND bien_id IS NULL'
    );
    const vacuumClient = await pool.connect();
    try { await vacuumClient.query('VACUUM FULL ANALYZE projets'); } finally { vacuumClient.release(); }
    res.send(`✅ ${result.rowCount} projet(s) supprimé(s). <a href="/admin/maintenance">← Retour</a>`);
  } catch (error) {
    res.status(500).send('Erreur : ' + error.message);
  }
});

app.post('/admin/maintenance/fix-toast', adminAuth.requirePage, async (req, res) => {
  try {
    // Réécriture de toutes les analyses pour marquer l'ancien TOAST comme mort
    await pool.query('UPDATE projets SET analysis = analysis');

    // VACUUM FULL hors transaction sur connexion dédiée
    const client = await pool.connect();
    try {
      await client.query('VACUUM FULL projets');
    } finally {
      client.release();
    }

    // Taille après
    const after = await pool.query(`
      SELECT
        pg_size_pretty(pg_relation_size('projets')) as donnees,
        pg_size_pretty(pg_indexes_size('projets')) as index,
        pg_size_pretty(pg_total_relation_size('projets') - pg_relation_size('projets') - pg_indexes_size('projets')) as toast,
        pg_size_pretty(pg_total_relation_size('projets')) as total
    `);
    const r = after.rows[0];
    res.send(`
      <html><head><meta charset="UTF-8"><style>
        body{font-family:Arial,sans-serif;max-width:600px;margin:60px auto;background:#f5f7fb}
        .card{background:white;border-radius:12px;padding:24px;box-shadow:0 2px 8px rgba(0,0,0,.1)}
        h2{color:#2d7a50}table{width:100%;border-collapse:collapse;margin-top:16px}
        th{background:#3d7a68;color:white;padding:10px}td{padding:9px;border-bottom:1px solid #eee;text-align:center}
        a{display:inline-block;margin-top:20px;padding:10px 20px;background:#3d7a68;color:white;border-radius:8px;text-decoration:none;font-weight:700}
      </style></head><body><div class="card">
        <h2>✅ TOAST nettoyé avec succès</h2>
        <table><thead><tr><th>Données</th><th>Index</th><th>TOAST</th><th>Total</th></tr></thead>
        <tbody><tr><td>${r.donnees}</td><td>${r.index}</td><td>${r.toast}</td><td><strong>${r.total}</strong></td></tr></tbody>
        </table>
        <a href="/admin/maintenance">← Retour maintenance</a>
      </div></body></html>
    `);
  } catch (error) {
    res.status(500).send('Erreur : ' + error.message);
  }
});

// Reconstruit la table projets proprement : sauvegarde → TRUNCATE → réinsertion
// Libère le TOAST gonflé que VACUUM FULL ne peut pas nettoyer à cause du pool
app.post('/admin/maintenance/rebuild-projets', adminAuth.requirePage, async (req, res) => {
  const client = await pool.connect();
  try {
    const avant = await client.query(`SELECT pg_size_pretty(pg_total_relation_size('projets')) as taille`);

    // 1. Lire toutes les lignes en mémoire
    const rows = await client.query('SELECT * FROM projets ORDER BY id');

    // 2. TRUNCATE vide physiquement le TOAST (impossible à faire autrement)
    await client.query('TRUNCATE TABLE projets');

    // 3. Réinsérer toutes les lignes
    for (const r of rows.rows) {
      await client.query(
        `INSERT INTO projets (id, user_id, user_email, mode, titre, analysis, data, created_at, updated_at, bien_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [r.id, r.user_id, r.user_email, r.mode, r.titre, r.analysis, r.data,
         r.created_at, r.updated_at, r.bien_id || null]
      );
    }

    // 4. Remettre la séquence au bon endroit
    await client.query(`SELECT setval('projets_id_seq', (SELECT MAX(id) FROM projets))`);

    const apres = await client.query(`SELECT pg_size_pretty(pg_total_relation_size('projets')) as taille`);

    res.send(`<html><head><meta charset="UTF-8"><style>
      body{font-family:Arial,sans-serif;max-width:600px;margin:60px auto;background:#f5f7fb}
      .card{background:white;border-radius:12px;padding:28px;box-shadow:0 2px 8px rgba(0,0,0,.1)}
      h2{color:#2d7a50}.big{font-size:32px;font-weight:800;color:#3d7a68}
      a{display:inline-block;margin-top:20px;padding:10px 20px;background:#3d7a68;color:white;border-radius:8px;text-decoration:none;font-weight:700}
    </style></head><body><div class="card">
      <h2>✅ Table projets reconstruite</h2>
      <p>${rows.rows.length} projets conservés</p>
      <p>Avant : <strong>${avant.rows[0].taille}</strong></p>
      <p>Après : <span class="big">${apres.rows[0].taille}</span></p>
      <a href="/admin/maintenance">← Retour maintenance</a>
    </div></body></html>`);
  } catch (err) {
    console.error('Erreur rebuild-projets:', err);
    res.status(500).send('Erreur : ' + err.message);
  } finally {
    client.release();
  }
});

// ============================================================
// DIAGNOSTIC SANTÉ — teste la connectivité Anthropic + DB
// ============================================================
app.get('/api/health', async (req, res) => {
  const result = { ok: true, anthropic: null, db: null, model: 'claude-sonnet-4-6' };
  try {
    const ping = await anthropic.messages.create({
      model: 'claude-sonnet-4-6',
      max_tokens: 10,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Réponds juste: OK' }] }]
    }, { timeout: 30000 });
    result.anthropic = 'ok';
    result.anthropic_response = ping.content[0]?.text?.slice(0, 50);
  } catch (e) {
    result.ok = false;
    result.anthropic = 'error';
    result.anthropic_error = e.message;
    result.anthropic_status = e.status || e.statusCode || null;
  }
  try {
    await pool.query('SELECT 1');
    result.db = 'ok';
  } catch (e) {
    result.ok = false;
    result.db = 'error';
    result.db_error = e.message;
  }
  res.status(result.ok ? 200 : 503).json(result);
});

// ============================================================
// GESTION D'ERREURS MULTER (fichier trop volumineux, etc.)
// ============================================================
app.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Fichier trop volumineux (maximum 20 Mo par fichier). Compressez votre PDF avant de le charger.' });
  }
  if (err && err.code === 'LIMIT_FILE_COUNT') {
    return res.status(413).json({ error: 'Trop de fichiers envoyés en une seule requête.' });
  }
  if (err && err.code === 'LIMIT_UNEXPECTED_FILE') {
    return res.status(400).json({ error: `Champ de fichier inattendu : "${err.field}". Réessayez.` });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Requête trop volumineuse. Réduisez la taille des fichiers.' });
  }
  console.error('Erreur non gérée:', err);
  if (!res.headersSent) {
    res.status(500).json({ error: err.message || 'Erreur serveur inattendue' });
  }
});

// ============================================================
// DÉMARRAGE
// ============================================================

const server = app.listen(PORT, () => {
  console.log(`🚀 RénoExpert Backend v3.3 lancé sur le port ${PORT}`);
  console.log(`🗄️ PostgreSQL : ${process.env.DATABASE_URL ? 'connecté' : '⚠️ NON CONFIGURÉ'}`);
  console.log(`📧 Brevo : ${BREVO_API_KEY ? 'configuré' : '⚠️ NON CONFIGURÉ'}`);
  console.log(`👑 Admin email : ${ADMIN_EMAIL || '⚠️ NON CONFIGURÉ'}`);
  console.log(`🔑 Admin token : ${ADMIN_TOKEN === 'admin123' ? '⚠️ Token par défaut' : '✅ configuré'}`);
  console.log(`💾 Backup auto : quotidien à 3h → ${NOTIFICATION_EMAIL || '⚠️ NOTIFICATION_EMAIL non configuré'}`);
});
server.setTimeout(300000);
server.keepAliveTimeout = 310000;
server.headersTimeout = 320000;
