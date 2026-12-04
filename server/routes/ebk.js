// École Biblique Kainos (EBK) — cours, tests automatiques, grand test, brevet sécurisé et administration.
// Les tables sont créées automatiquement au démarrage : aucune action manuelle sur la base de données.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const PDFDocument = require('pdfkit');
const pool = require('../db/pool');
const { requireAuth, requireAdmin, JWT_SECRET } = require('../lib/auth-middleware');

let QRCode = null;
try { QRCode = require('qrcode'); } catch (e) { console.warn('[ebk] module "qrcode" absent : brevets sans code QR'); }
let multer = null;
try { multer = require('multer'); } catch (e) { console.warn('[ebk] module "multer" absent : import de syllabus indisponible'); }

const router = express.Router();
router.use(express.json({ limit: '3mb' }));

const PASS_THRESHOLD = 0.7;   // 70 % pour réussir un test (comme l'espace d'étude)
const COURSE_QUIZ_SIZE = 15;  // test de chaque cours
const GRAND_QUIZ_SIZE = 80;   // grand test final
const POOL_TARGET = 45;       // réserve de questions générées par cours

const DEFAULT_SETTINGS = { about: '', contact: '', pay_number: '+243999983163' };

// ---------- Base de données ----------
let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ebk_sessions (
          id SERIAL PRIMARY KEY,
          title TEXT NOT NULL,
          period_label TEXT,
          status TEXT NOT NULL DEFAULT 'a_venir',
          description TEXT,
          registration_open BOOLEAN NOT NULL DEFAULT false,
          classroom_open BOOLEAN NOT NULL DEFAULT false,
          position INTEGER NOT NULL DEFAULT 0,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS ebk_courses (
          id SERIAL PRIMARY KEY,
          session_id INTEGER NOT NULL REFERENCES ebk_sessions(id) ON DELETE CASCADE,
          position INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL,
          teacher TEXT,
          description TEXT,
          youtube_url TEXT,
          syllabus_text TEXT,
          syllabus_url TEXT,
          syllabus_file BYTEA,
          syllabus_filename TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS ebk_questions (
          id SERIAL PRIMARY KEY,
          course_id INTEGER NOT NULL REFERENCES ebk_courses(id) ON DELETE CASCADE,
          question_text TEXT NOT NULL,
          choices JSONB NOT NULL,
          correct_choice_index INTEGER NOT NULL,
          source TEXT NOT NULL DEFAULT 'manuel'
        );
        CREATE TABLE IF NOT EXISTS ebk_students (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          session_id INTEGER NOT NULL REFERENCES ebk_sessions(id) ON DELETE CASCADE,
          full_name TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (user_id, session_id)
        );
        CREATE TABLE IF NOT EXISTS ebk_attempts (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          session_id INTEGER NOT NULL REFERENCES ebk_sessions(id) ON DELETE CASCADE,
          course_id INTEGER REFERENCES ebk_courses(id) ON DELETE CASCADE,
          passed BOOLEAN NOT NULL,
          score INTEGER,
          attempted_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS ebk_quiz_sessions (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          session_id INTEGER NOT NULL REFERENCES ebk_sessions(id) ON DELETE CASCADE,
          course_id INTEGER,
          question_ids JSONB NOT NULL,
          used BOOLEAN NOT NULL DEFAULT false,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        ALTER TABLE ebk_quiz_sessions ADD COLUMN IF NOT EXISTS result JSONB;
        CREATE TABLE IF NOT EXISTS ebk_certificates (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          session_id INTEGER NOT NULL REFERENCES ebk_sessions(id) ON DELETE CASCADE,
          full_name TEXT NOT NULL,
          code TEXT UNIQUE NOT NULL,
          score INTEGER,
          issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (user_id, session_id)
        );
        CREATE TABLE IF NOT EXISTS ebk_settings (key TEXT PRIMARY KEY, value TEXT);
      `);
      const hadPrice = (await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='ebk_sessions' AND column_name='price_usd'")).rows.length > 0;
      await pool.query(`
        ALTER TABLE ebk_sessions ADD COLUMN IF NOT EXISTS price_usd NUMERIC(8,2);
        ALTER TABLE ebk_students ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'en_attente';
        ALTER TABLE ebk_students ADD COLUMN IF NOT EXISTS payment_proof BYTEA;
        ALTER TABLE ebk_students ADD COLUMN IF NOT EXISTS payment_proof_mime TEXT;
        ALTER TABLE ebk_students ADD COLUMN IF NOT EXISTS payment_note TEXT;
        ALTER TABLE ebk_students ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
        ALTER TABLE ebk_students ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
        ALTER TABLE ebk_certificates ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;
        ALTER TABLE ebk_sessions ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ;
        ALTER TABLE ebk_sessions ADD COLUMN IF NOT EXISTS ends_at TIMESTAMPTZ;
        ALTER TABLE ebk_sessions ADD COLUMN IF NOT EXISTS opened_notified BOOLEAN NOT NULL DEFAULT false;
        ALTER TABLE ebk_students ADD COLUMN IF NOT EXISTS whatsapp TEXT;
        CREATE TABLE IF NOT EXISTS ebk_push (
          id SERIAL PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          endpoint TEXT UNIQUE NOT NULL,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
      `);
      if (!hadPrice) {
        await pool.query("UPDATE ebk_sessions SET price_usd = 10 WHERE position = 1 AND price_usd IS NULL");
        await pool.query("UPDATE ebk_sessions SET title = 'Session 1 en ligne' WHERE position = 1 AND title = 'Session 1'");
      }
      const n = (await pool.query('SELECT COUNT(*)::int AS n FROM ebk_sessions')).rows[0].n;
      if (!n) {
        await pool.query(
          `INSERT INTO ebk_sessions (title, period_label, status, description, registration_open, classroom_open, position, price_usd) VALUES
           ('Session 1 en ligne', 'Juillet 2026', 'terminee', 'Première session de l''École Biblique Kainos, reprise en ligne : suivez les cours à votre rythme.', true, true, 1, 10),
           ('Session 2', 'Juillet 2027', 'a_venir', 'Prochaine session de l''École Biblique Kainos.', false, false, 2, NULL)`
        );
      }
    })().catch((err) => { schemaReady = null; throw err; });
  }
  return schemaReady;
}
ensureSchema().catch((err) => console.error('[ebk] base de données :', err.message));

router.use(async (req, res, next) => {
  try { await ensureSchema(); maybeOpenDue(); next(); }
  catch (err) { res.status(503).json({ message: 'L\'espace EBK est momentanément indisponible.' }); }
});

const wrap = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
  console.error('[ebk]', err.message);
  if (!res.headersSent) res.status(500).json({ message: err.message });
});

// ---------- Outils ----------
async function getSettings() {
  const s = { ...DEFAULT_SETTINGS };
  (await pool.query('SELECT key, value FROM ebk_settings')).rows.forEach((r) => { if (r.key in DEFAULT_SETTINGS) s[r.key] = r.value; });
  return s;
}
const openSession = async () => (await pool.query('SELECT * FROM ebk_sessions WHERE classroom_open ORDER BY position, id LIMIT 1')).rows[0] || null;
// Session proposée à l'inscription quand aucune salle n'est ouverte : la prochaine session programmée dont les inscriptions sont ouvertes
const upcomingSession = async () => (await pool.query('SELECT * FROM ebk_sessions WHERE NOT classroom_open AND registration_open ORDER BY (starts_at IS NULL), starts_at, position, id LIMIT 1')).rows[0] || null;
const sessionById = async (id) => { const n = parseInt(id, 10); return Number.isInteger(n) ? ((await pool.query('SELECT * FROM ebk_sessions WHERE id=$1', [n])).rows[0] || null) : null; };
const pickSession = async (id) => { if (id) { const s = await sessionById(id); if (s) return s; } return (await openSession()) || (await upcomingSession()); };
const coursesOf = async (sid) => (await pool.query('SELECT id, position, title, teacher, description, youtube_url, syllabus_url, (syllabus_file IS NOT NULL) AS has_file, (COALESCE(length(syllabus_text),0) > 0) AS has_text FROM ebk_courses WHERE session_id=$1 ORDER BY position, id', [sid])).rows;
async function passedSet(userId, sid) {
  const r = await pool.query('SELECT DISTINCT course_id FROM ebk_attempts WHERE user_id=$1 AND session_id=$2 AND course_id IS NOT NULL AND passed=true', [userId, sid]);
  return new Set(r.rows.map((x) => x.course_id));
}
function newCode(year) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i++) code += alphabet[bytes[i] % alphabet.length];
  return `EBK-PART-${year}-${code}`;
}
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
// Date à l'heure de Kinshasa (UTC+1), ex. « 02 août 2026 »
function frDate(d) {
  const k = new Date(new Date(d).getTime() + 3600 * 1000);
  return `${String(k.getUTCDate()).padStart(2, '0')} ${MONTHS[k.getUTCMonth()]} ${k.getUTCFullYear()}`;
}
const shuffle = (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').trim();

function gradeQuiz(questions, orderedIds, answers) {
  const byId = new Map(questions.map((q) => [q.id, q]));
  let correct = 0;
  const wrong = [];
  orderedIds.forEach((id) => {
    const q = byId.get(id);
    if (!q) return;
    const chosen = answers && answers[q.id] !== undefined ? Number(answers[q.id]) : -1;
    if (chosen === q.correct_choice_index) correct++;
    else wrong.push({ id: q.id, question_text: q.question_text, choices: q.choices, your_answer: chosen, correct_answer: q.correct_choice_index });
  });
  const total = orderedIds.length;
  return { correct, total, score: total ? correct / total : 0, wrong };
}

// ---------- Pré-inscriptions : ouverture programmée de la salle de classe + notification des inscrits ----------
let webpush = null;
try { webpush = require('web-push'); } catch (e) { console.warn('[ebk] module web-push absent : notifications indisponibles'); }
let vapidReady = null;
// Clés des notifications : créées automatiquement au premier besoin et gardées en base (aucune réglage manuel)
function ensureVapid() {
  if (!webpush) return Promise.resolve(null);
  if (!vapidReady) {
    vapidReady = (async () => {
      const m = {};
      (await pool.query(`SELECT key, value FROM ebk_settings WHERE key IN ('vapid_public','vapid_private')`)).rows.forEach((r) => { m[r.key] = r.value; });
      if (!m.vapid_public || !m.vapid_private) {
        const k = webpush.generateVAPIDKeys();
        await pool.query(`INSERT INTO ebk_settings (key, value) VALUES ('vapid_public',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [k.publicKey]);
        await pool.query(`INSERT INTO ebk_settings (key, value) VALUES ('vapid_private',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [k.privateKey]);
        m.vapid_public = k.publicKey; m.vapid_private = k.privateKey;
      }
      webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://mna-world.org', m.vapid_public, m.vapid_private);
      return m.vapid_public;
    })().catch((err) => { vapidReady = null; console.error('[ebk] clés de notification :', err.message); return null; });
  }
  return vapidReady;
}

async function pushToUsers(userIds, payload) {
  if (!webpush || !userIds.length) return 0;
  if (!(await ensureVapid())) return 0;
  const subs = (await pool.query('SELECT id, endpoint, p256dh, auth FROM ebk_push WHERE user_id = ANY($1::int[])', [userIds])).rows;
  let sent = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 86400, urgency: 'high' });
      sent++;
    } catch (err) {
      if (err.statusCode === 404 || err.statusCode === 410) await pool.query('DELETE FROM ebk_push WHERE id=$1', [s.id]).catch(() => {});
      else console.error('[ebk] notification :', err.statusCode || err.message);
    }
  }));
  return sent;
}

// Au jour J (date de début programmée par l'administration) : la salle de classe de la session s'ouvre toute seule
// et les inscrits validés sont prévenus par notification. Chaque session n'est traitée qu'une seule fois.
let dueRunning = false, dueLast = 0;
async function openDueSessions() {
  if (dueRunning) return;
  dueRunning = true;
  try {
    await ensureSchema();
    const due = (await pool.query('SELECT id, title FROM ebk_sessions WHERE starts_at IS NOT NULL AND starts_at <= now() AND NOT opened_notified ORDER BY starts_at, id')).rows;
    for (const s of due) {
      const claimed = (await pool.query('UPDATE ebk_sessions SET opened_notified=true WHERE id=$1 AND NOT opened_notified RETURNING id', [s.id])).rows[0];
      if (!claimed) continue;
      await pool.query('UPDATE ebk_sessions SET classroom_open=false WHERE id<>$1', [s.id]);
      await pool.query(`UPDATE ebk_sessions SET classroom_open=true, status='en_cours' WHERE id=$1`, [s.id]);
      const ids = (await pool.query(`SELECT DISTINCT user_id FROM ebk_students WHERE session_id=$1 AND payment_status='confirme'`, [s.id])).rows.map((r) => r.user_id);
      const n = await pushToUsers(ids, { title: 'École Biblique Kainos', body: `La salle de classe de « ${s.title} » est ouverte. Entrez maintenant !`, url: '/ebk.html#classe', tag: 'ebk-session-' + s.id });
      console.log(`[ebk] session ${s.id} ouverte ; ${n} notification(s) envoyée(s)`);
    }
  } catch (err) { console.error('[ebk] ouverture programmée :', err.message); }
  finally { dueRunning = false; dueLast = Date.now(); }
}
function maybeOpenDue() { if (Date.now() - dueLast > 15000) openDueSessions(); }
ensureSchema().then(() => { openDueSessions(); setInterval(openDueSessions, 60000); }).catch(() => {});

// ---------- Public ----------
router.get('/info', wrap(async (req, res) => {
  const sessions = (await pool.query('SELECT id, title, period_label, status, description, registration_open, classroom_open, price_usd, starts_at, ends_at FROM ebk_sessions ORDER BY position, id')).rows;
  const courses = (await pool.query('SELECT id, session_id, position, title, teacher, description FROM ebk_courses ORDER BY position, id')).rows;
  res.json({ now: new Date().toISOString(), settings: await getSettings(), sessions: sessions.map((s) => ({ ...s, courses: courses.filter((c) => c.session_id === s.id) })) });
}));

// Vérification d'un brevet (page ouverte par le code QR) — n'expose que le nom, la session, la date et le résultat
router.get('/verify/:code', wrap(async (req, res) => {
  const r = (await pool.query(
    `SELECT c.code, c.full_name, c.score, c.issued_at, c.started_at, s.title, s.period_label
       FROM ebk_certificates c JOIN ebk_sessions s ON s.id = c.session_id
      WHERE upper(c.code) = upper($1)`, [String(req.params.code || '').trim()]
  )).rows[0];
  if (!r) return res.status(404).json({ valid: false, message: 'Aucun brevet ne correspond à ce code.' });
  res.json({ valid: true, certificate: r });
}));

// ---------- Brevet PDF : reproduction fidèle du modèle de l'école (fond, filigrane KAINOS, logo, bordure) ----------
const ASSETS = path.join(__dirname, '..', 'assets');
const TEMPLATE = path.join(ASSETS, 'ebk-brevet-modele.png');
const PAGE_W = 842, PAGE_H = 595.25;

function pickFont(doc, name, file, fallback) {
  try {
    const p = path.join(ASSETS, 'fonts', file);
    if (!fs.existsSync(p)) return fallback;
    doc.registerFont(name, p);
    doc.font(name);
    return name;
  } catch (e) { return fallback; }
}

router.get('/certificate', wrap(async (req, res) => {
  let decoded;
  try { decoded = jwt.verify(String(req.query.token || ''), JWT_SECRET); } catch (e) { return res.status(401).json({ message: 'Lien expiré, rechargez la page.' }); }
  if (decoded.purpose !== 'ebk-certificate') return res.status(401).json({ message: 'Lien invalide' });
  const cert = (await pool.query(
    `SELECT c.*, st.started_at AS st_started, st.confirmed_at, st.created_at AS enrolled_at
       FROM ebk_certificates c LEFT JOIN ebk_students st ON st.user_id = c.user_id AND st.session_id = c.session_id
      WHERE c.user_id=$1 AND c.session_id=$2`, [decoded.userId, decoded.sessionId]
  )).rows[0];
  if (!cert) return res.status(403).json({ message: 'Le brevet n\'est pas encore disponible.' });

  // Dates : début = ouverture du premier cours ; fin = réussite du grand test = date de délivrance du brevet
  const start = cert.started_at || cert.st_started || cert.confirmed_at || cert.enrolled_at || cert.issued_at;
  const end = cert.issued_at;
  const startTxt = frDate(start), endTxt = frDate(end);
  const sessionLine = (startTxt === endTxt ? `SESSION 1 EN LIGNE  ·  LE ${endTxt}` : `SESSION 1 EN LIGNE  ·  DU ${startTxt} AU ${endTxt}`).toUpperCase();

  // Code QR personnel : il mène à la page de vérification de CE brevet
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const verifyUrl = `${proto}://${req.get('host')}/ebk-verification.html?code=${encodeURIComponent(cert.code)}`;
  let qr = null;
  if (QRCode) { try { qr = await QRCode.toBuffer(verifyUrl, { margin: 1, width: 600, errorCorrectionLevel: 'M' }); } catch (e) { qr = null; } }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="brevet-ebk.pdf"');
  const doc = new PDFDocument({ size: [PAGE_W, PAGE_H], margin: 0, info: { Title: 'Brevet de participation — École Biblique Kainos', Author: 'École Biblique Kainos' } });
  doc.pipe(res);
  const fBold = pickFont(doc, 'ebk-bold', 'Caladea-Bold.ttf', 'Helvetica-Bold');
  const fReg = pickFont(doc, 'ebk-reg', 'Caladea-Regular.ttf', 'Helvetica');
  const fItal = pickFont(doc, 'ebk-ital', 'texgyrepagella-italic.otf', 'Helvetica-Oblique');

  if (fs.existsSync(TEMPLATE)) doc.image(TEMPLATE, 0, 0, { width: PAGE_W, height: PAGE_H });

  // Texte centré sur cx, ligne de base à yBase (repère du modèle, origine en bas)
  const put = (txt, cx, yBase, font, size, color, spacing) => {
    doc.font(font).fontSize(size).fillColor(color);
    const w = doc.widthOfString(txt) + spacing * Math.max(0, txt.length - 1);
    doc.text(txt, cx - w / 2, PAGE_H - yBase, { baseline: 'alphabetic', lineBreak: false, characterSpacing: spacing });
  };
  const NAVY = '#0D1B2A', GOLD = '#C8A951', GREY = '#5A5A5A';

  put(sessionLine, 421.13, 297.13, fBold, 8.5, NAVY, 1.5);
  // 2e ligne du texte de reconnaissance (session en ligne)
  put('fondements doctrinaux de la nouvelle alliance, dispensée en ligne sur mna-world.org sous l’autorité du Ministère de la Nouvelle Alliance.', 421.13, 165.58, fItal, 11, '#3A3A3A', 0);

  let name = String(cert.full_name || '').toUpperCase();
  let size = 17;
  doc.font(fBold).fontSize(size);
  while (size > 10 && doc.widthOfString(name) + 0.6 * name.length > 350) { size -= 0.5; doc.fontSize(size); }
  put(name, 421.13, 235.5, fBold, size, NAVY, 0.6);

  put(`Fait à Kinshasa, République Démocratique du Congo, le ${endTxt}`, 421.13, 65.525, fItal, 8, GREY, 0);

  if (qr) doc.image(qr, 727.7, PAGE_H - 61.85 - 55.1, { width: 55.1, height: 55.1 });
  put(cert.code, 755.25, 51.525, fReg, 6, GOLD, 0.45);
  doc.end();
}));

// Fichier du syllabus (lien à durée limitée, délivré uniquement aux étudiants ayant accès au cours)
router.get('/syllabus-file/:id', wrap(async (req, res) => {
  let d;
  try { d = jwt.verify(String(req.query.token || ''), JWT_SECRET); } catch (e) { return res.status(401).json({ message: 'Lien expiré' }); }
  if (d.purpose !== 'ebk-syllabus' || String(d.courseId) !== String(req.params.id)) return res.status(401).json({ message: 'Lien invalide' });
  const c = (await pool.query('SELECT syllabus_file, syllabus_filename FROM ebk_courses WHERE id=$1', [req.params.id])).rows[0];
  if (!c || !c.syllabus_file) return res.status(404).json({ message: 'Fichier non disponible' });
  const isPdf = /\.pdf$/i.test(c.syllabus_filename || '');
  res.setHeader('Content-Type', isPdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  res.setHeader('Content-Disposition', `${isPdf ? 'inline' : 'attachment'}; filename="${(c.syllabus_filename || 'syllabus').replace(/"/g, '')}"`);
  res.send(c.syllabus_file);
}));

// ---------- Espace étudiant (connexion requise) ----------
router.use(requireAuth);

async function studentState(userId, forced) {
  const session = forced || (await openSession()) || (await upcomingSession());
  if (!session) return { session: null };
  const settings = await getSettings();
  const out = {
    session: { id: session.id, title: session.title, period_label: session.period_label, registration_open: session.registration_open, classroom_open: session.classroom_open, starts_at: session.starts_at, ends_at: session.ends_at, server_now: new Date().toISOString() },
    payment: { price_usd: Number(session.price_usd || 0), pay_number: settings.pay_number },
    student: null, courses: [], all_passed: false, certificate: null, dates: null,
  };
  const student = (await pool.query(
    'SELECT full_name, payment_status, payment_note, started_at, confirmed_at, created_at, (payment_proof IS NOT NULL) AS has_proof FROM ebk_students WHERE user_id=$1 AND session_id=$2', [userId, session.id]
  )).rows[0];
  if (!student) return out;
  out.student = { full_name: student.full_name, payment_status: student.payment_status, payment_note: student.payment_note, has_proof: student.has_proof };
  if (!session.classroom_open && student.payment_status === 'confirme') return out;   // validé, mais la salle ne s'ouvre qu'au jour J
  if (student.payment_status !== 'confirme') return out;   // accès à la salle de classe après confirmation de l'administration
  const courses = await coursesOf(session.id);
  const passed = await passedSet(userId, session.id);
  out.courses = courses.map((c, i) => ({
    id: c.id, position: i + 1, title: c.title, teacher: c.teacher, description: c.description,
    passed: passed.has(c.id), unlocked: i === 0 || passed.has(courses[i - 1].id),
  }));
  out.all_passed = courses.length > 0 && courses.every((c) => passed.has(c.id));
  out.certificate = (await pool.query('SELECT code, score, issued_at FROM ebk_certificates WHERE user_id=$1 AND session_id=$2', [userId, session.id])).rows[0] || null;
  out.dates = { start: student.started_at || null, end: out.certificate ? out.certificate.issued_at : null };
  out.grand_quiz_size = GRAND_QUIZ_SIZE;
  out.course_quiz_size = COURSE_QUIZ_SIZE;
  return out;
}

router.get('/me', wrap(async (req, res) => res.json(await studentState(req.user.id, req.query.session_id ? await sessionById(req.query.session_id) : null))));

// Notifications : clé publique, puis enregistrement de l'appareil (pour être prévenu à l'ouverture de la salle de classe)
router.get('/push-key', wrap(async (req, res) => {
  const key = await ensureVapid();
  if (!key) return res.status(503).json({ message: 'Les notifications sont indisponibles pour le moment.' });
  res.json({ key });
}));
router.post('/push-subscribe', wrap(async (req, res) => {
  const sub = req.body && req.body.subscription;
  if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return res.status(400).json({ message: 'Abonnement invalide.' });
  await pool.query(
    'INSERT INTO ebk_push (user_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4) ON CONFLICT (endpoint) DO UPDATE SET user_id=$1, p256dh=$3, auth=$4',
    [req.user.id, sub.endpoint.slice(0, 1000), String(sub.keys.p256dh), String(sub.keys.auth)]
  );
  res.json({ ok: true });
}));

// Capture d'écran du paiement (envoyée depuis le champ d'inscription)
const proofUpload = multer ? multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } }).single('proof') : null;
const withProof = (req, res, next) => {
  if (!proofUpload) return next();
  proofUpload(req, res, (err) => {
    if (err) return res.status(400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? 'Image trop lourde (8 Mo maximum).' : 'Envoi de la capture impossible.' });
    next();
  });
};
const PROOF_MIME = /^image\/(jpeg|png|webp)$/;

// Inscription : nom complet (qui figurera sur le brevet) + capture du paiement. L'accès s'ouvre quand l'administration confirme.
router.post('/enroll', withProof, wrap(async (req, res) => {
  const name = cleanName(req.body.full_name);
  if (name.length < 5 || !name.includes(' ')) return res.status(400).json({ message: 'Écrivez votre nom complet (prénom et nom), tel qu\'il doit figurer sur le brevet.' });
  if (name.length > 120) return res.status(400).json({ message: 'Nom trop long.' });
  const wa = String(req.body.whatsapp || '').replace(/[^\d+]/g, '').slice(0, 20);
  if (wa.replace(/\D/g, '').length < 8) return res.status(400).json({ message: "Indiquez votre numéro WhatsApp, avec l'indicatif du pays (ex. +243...)." });
  const session = await pickSession(req.body.session_id);
  if (!session) return res.status(404).json({ message: 'Aucune session n\'est ouverte pour le moment.' });
  const existing = (await pool.query('SELECT id FROM ebk_students WHERE user_id=$1 AND session_id=$2', [req.user.id, session.id])).rows[0];
  if (existing) return res.status(409).json({ message: 'Vous êtes déjà inscrit.' });
  if (!session.registration_open) return res.status(403).json({ message: 'Les inscriptions sont fermées pour le moment.' });
  const paid = Number(session.price_usd || 0) > 0;
  const file = req.file;
  if (paid) {
    if (!file) return res.status(400).json({ message: 'Joignez la capture d\'écran de votre paiement.' });
    if (!PROOF_MIME.test(file.mimetype)) return res.status(400).json({ message: 'La capture doit être une image (JPG, PNG ou WEBP).' });
  }
  await pool.query(
    `INSERT INTO ebk_students (user_id, session_id, full_name, payment_status, payment_proof, payment_proof_mime, confirmed_at, whatsapp)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [req.user.id, session.id, name, (paid || !session.classroom_open) ? 'en_attente' : 'confirme', paid ? file.buffer : null, paid ? file.mimetype : null, (paid || !session.classroom_open) ? null : new Date(), wa]
  );
  res.status(201).json(await studentState(req.user.id, session));
}));

// Nouvel envoi de la capture (paiement refusé ou capture illisible)
router.post('/payment-proof', withProof, wrap(async (req, res) => {
  const session = await pickSession(req.body.session_id);
  if (!session) return res.status(404).json({ message: 'Aucune session ouverte.' });
  const st = (await pool.query('SELECT payment_status FROM ebk_students WHERE user_id=$1 AND session_id=$2', [req.user.id, session.id])).rows[0];
  if (!st) return res.status(404).json({ message: 'Inscrivez-vous d\'abord.' });
  if (st.payment_status === 'confirme') return res.status(409).json({ message: 'Votre paiement est déjà confirmé.' });
  const file = req.file;
  if (!file) return res.status(400).json({ message: 'Joignez la capture d\'écran de votre paiement.' });
  if (!PROOF_MIME.test(file.mimetype)) return res.status(400).json({ message: 'La capture doit être une image (JPG, PNG ou WEBP).' });
  await pool.query(
    "UPDATE ebk_students SET payment_proof=$3, payment_proof_mime=$4, payment_status='en_attente', payment_note=NULL WHERE user_id=$1 AND session_id=$2",
    [req.user.id, session.id, file.buffer, file.mimetype]
  );
  res.json(await studentState(req.user.id, session));
}));

// Correction du nom — impossible une fois le brevet délivré
router.put('/name', wrap(async (req, res) => {
  const name = cleanName(req.body.full_name);
  if (name.length < 5 || !name.includes(' ') || name.length > 120) return res.status(400).json({ message: 'Écrivez votre nom complet (prénom et nom).' });
  const session = await openSession();
  if (!session) return res.status(404).json({ message: 'Aucune session ouverte.' });
  const cert = (await pool.query('SELECT 1 FROM ebk_certificates WHERE user_id=$1 AND session_id=$2', [req.user.id, session.id])).rows[0];
  if (cert) return res.status(403).json({ message: 'Votre brevet est déjà délivré : le nom ne peut plus être modifié.' });
  await pool.query('UPDATE ebk_students SET full_name=$3 WHERE user_id=$1 AND session_id=$2', [req.user.id, session.id, name]);
  res.json(await studentState(req.user.id));
}));

// Charge un cours si l'étudiant y a droit ; répond lui-même en cas de refus
async function accessCourse(req, res) {
  const course = (await pool.query('SELECT * FROM ebk_courses WHERE id=$1', [req.params.id])).rows[0];
  if (!course) { res.status(404).json({ message: 'Cours introuvable' }); return null; }
  const session = await openSession();
  if (!session || session.id !== course.session_id) { res.status(403).json({ message: 'Ce cours n\'est pas ouvert.' }); return null; }
  const student = (await pool.query('SELECT payment_status FROM ebk_students WHERE user_id=$1 AND session_id=$2', [req.user.id, session.id])).rows[0];
  if (!student) { res.status(403).json({ message: 'Inscrivez-vous d\'abord à la salle de classe.' }); return null; }
  if (student.payment_status !== 'confirme') { res.status(403).json({ message: 'Votre inscription n\'est pas encore confirmée par l\'administration.' }); return null; }
  const courses = await coursesOf(session.id);
  const idx = courses.findIndex((c) => c.id === course.id);
  const passed = await passedSet(req.user.id, session.id);
  if (idx > 0 && !passed.has(courses[idx - 1].id)) { res.status(403).json({ message: 'Réussissez d\'abord le test du cours précédent.' }); return null; }
  return { course, session, courses, idx, passed: passed.has(course.id) };
}

router.get('/courses/:id', wrap(async (req, res) => {
  const a = await accessCourse(req, res);
  if (!a) return;
  const c = a.course;
  await pool.query('UPDATE ebk_students SET started_at = now() WHERE user_id=$1 AND session_id=$2 AND started_at IS NULL', [req.user.id, a.session.id]);
  const next = a.courses[a.idx + 1];
  res.json({
    id: c.id, position: a.idx + 1, total: a.courses.length, title: c.title, teacher: c.teacher, description: c.description,
    youtube_url: c.youtube_url, syllabus_text: c.syllabus_text, syllabus_url: c.syllabus_url,
    has_file: !!c.syllabus_file, file_name: c.syllabus_filename, passed: a.passed, next_course_id: a.passed && next ? next.id : null,
    has_test: String(c.syllabus_text || '').trim().length >= SYLLABUS_MIN,
  });
}));

// Lien à durée limitée pour ouvrir le fichier du syllabus dans un nouvel onglet
// Cours sans test (pas de syllabus exploitable) : l'étudiant passe au cours suivant ; la progression est enregistrée (sans note)
router.post('/courses/:id/continue', wrap(async (req, res) => {
  const a = await accessCourse(req, res);
  if (!a) return;
  if (String(a.course.syllabus_text || '').trim().length >= SYLLABUS_MIN) {
    return res.status(400).json({ message: 'Ce cours a maintenant un test : réussissez-le pour passer au cours suivant.' });
  }
  if (!a.passed) {
    await pool.query('INSERT INTO ebk_attempts (user_id, session_id, course_id, passed, score) VALUES ($1,$2,$3,true,NULL)', [req.user.id, a.session.id, a.course.id]);
  }
  const next = a.courses[a.idx + 1];
  res.json({ passed: true, next_course_id: next ? next.id : null });
}));

router.get('/courses/:id/syllabus-link', wrap(async (req, res) => {
  const a = await accessCourse(req, res);
  if (!a) return;
  const t = jwt.sign({ courseId: a.course.id, userId: req.user.id, purpose: 'ebk-syllabus' }, JWT_SECRET, { expiresIn: '10m' });
  res.json({ url: `/api/ebk/syllabus-file/${a.course.id}?token=${t}` });
}));

// ---------- Tests personnalisés : questions uniques générées pour chaque étudiant à partir du syllabus du cours ----------
const SYLLABUS_MIN = 500;                  // en dessous, le cours n'a pas de syllabus exploitable : pas de test
const PERSO_ASK = COURSE_QUIZ_SIZE + 3;    // marge pour écarter les questions invalides
const PERSO_ANGLES = [
  'les définitions et les notions clés',
  'les références bibliques citées et leur sens',
  'les causes, les conséquences et l\'enchaînement des idées',
  'les applications pratiques et les exhortations',
  'les détails précis (noms, termes, chiffres, lieux)',
  'l\'idée principale de chaque partie du texte',
];
const persoInflight = new Map();
const REUSE_OPEN_QUIZ = false;   // faux : chaque ouverture ou rafraîchissement génère un NOUVEAU test (anti-triche)

// Texte envoyé à l'IA : tout le syllabus s'il est court ; sinon 3 passages tirés au hasard (chaque étudiant a donc des questions différentes)
function persoExcerpt(text) {
  const MAX = 30000;
  if (text.length <= MAX) return text;
  const part = Math.floor(MAX / 3), span = text.length - part;
  const starts = [0, 1, 2].map(() => Math.floor(Math.random() * span)).sort((x, y) => x - y);
  return starts.map((s) => text.slice(s, s + part)).join('\n\n[…]\n\n');
}

async function callMistralPerso(prompt) {
  const response = await fetch('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.MISTRAL_API_KEY}` },
    body: JSON.stringify({ model: 'mistral-small-latest', max_tokens: 6000, temperature: 0.9, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(120000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || (data.error && data.error.message) || 'Erreur du service IA');
  let raw = ((data.choices && data.choices[0] && data.choices[0].message.content) || '{}').trim();
  raw = raw.replace(/^```(json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(raw); }
  catch (e) { const m = raw.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); throw new Error('Réponse IA non exploitable'); }
}

async function generatePersoQuestions(course) {
  if (!process.env.MISTRAL_API_KEY) throw new Error('clé MISTRAL_API_KEY absente');
  const excerpt = persoExcerpt(String(course.syllabus_text || '').trim());
  const angles = shuffle(PERSO_ANGLES).slice(0, 2).join(' ; ');
  const prompt = `Voici le syllabus d'un cours d'école biblique intitulé « ${course.title} ».

TEXTE :
${excerpt}

Tâche : génère exactement ${PERSO_ASK} questions à choix multiples (4 propositions chacune) qui testent la compréhension de ce texte. Elles doivent être STRICTEMENT et ENTIÈREMENT fondées sur ce texte : rien d'extérieur au syllabus. Ce test est personnel et unique : varie les passages interrogés et privilégie en particulier ${angles}.

Règles impératives :
- Chaque question porte sur un point DIFFÉRENT (aucun doublon).
- Les 3 mauvaises réponses sont des affirmations plausibles inspirées du texte, jamais absurdes.
- Une seule bonne réponse, sans ambiguïté.
- Réponds UNIQUEMENT avec un objet JSON de cette forme exacte, sans aucun texte autour :
{"questions":[{"question_text":"...","choices":["...","...","...","..."],"correct_choice_index":0}]}`;
  let out;
  try { out = await callMistralPerso(prompt); } catch (e) { out = await callMistralPerso(prompt); }
  const list = [], seen = new Set();
  for (const q of (out.questions || [])) {
    if (!validQuestion(q) || seen.has(normText(q.question_text))) continue;
    seen.add(normText(q.question_text));
    list.push(shuffleChoices(q));
    if (list.length >= COURSE_QUIZ_SIZE) break;
  }
  if (list.length < COURSE_QUIZ_SIZE) throw new Error(`seulement ${list.length} questions valides produites`);
  return list;
}

// ---------- Génération sans IA : questions « texte à trous » tirées mot pour mot du syllabus ----------
const FR_STOP = new Set('pendant cependant toutefois puisque lorsque également ainsi toujours jamais encore après avant depuis pourquoi comment beaucoup plusieurs quelque quelques certains certaines comme parce autres notamment souvent pourtant désormais environ pourrait devrait faudrait toutes lesquels lesquelles auquel duquel parmi malgré durant devant derrière dessus dessous aucun aucune chacun chacune quiconque pouvoir devoir falloir étant ayant faisant selon vers entre être avoir faire dire voir savoir peuvent doivent seront étaient avaient seraient auront avons avez avait était serait sommes soyez'.split(' '));

function localDistractors(vocabList, ans, sentKeys) {
  const suf = ans.w.slice(-2).toLowerCase();
  const scored = [];
  for (const v of vocabList) {
    if (v.key === ans.key || v.kind !== ans.kind || sentKeys.has(v.key)) continue;
    const gap = Math.abs(v.w.length - ans.w.length);
    if (ans.kind !== 'num' && gap > Math.max(4, ans.w.length * 0.5)) continue;
    scored.push({ w: v.w, score: (v.w.slice(-2).toLowerCase() === suf ? 2 : 0) + (gap <= 2 ? 1 : 0) + Math.random() * 1.5 });
  }
  scored.sort((x, y) => y.score - x.score);
  return scored.slice(0, 3).map((x) => x.w);
}

async function generateLocalQuestions(course) {
  const text = String(course.syllabus_text || '').replace(/\r/g, '');
  const sentences = [];
  text.split(/\n+/).forEach((line) => {
    line = line.trim();
    if (!line || line.charAt(0) === '#') return;
    line = line.replace(/^([-•*–]|\d+[.)])\s+/, '');
    line.split(/(?<=[.!?…])\s+(?=[\p{Lu}«"“(\d])/u).forEach((s) => {
      s = s.trim();
      if (s.length >= 60 && s.length <= 280 && s.split(/\s+/).length >= 9 && s.indexOf('_') < 0) sentences.push(s);
    });
  });
  const TOKEN = /\p{L}+|\d+/gu;
  const toks = sentences.map((s) => {
    const arr = [];
    let m;
    TOKEN.lastIndex = 0;
    while ((m = TOKEN.exec(s))) arr.push({ w: m[0], i: m.index, key: m[0].toLowerCase(), kind: /^\d+$/.test(m[0]) ? 'num' : (/^\p{Lu}/u.test(m[0]) ? 'cap' : 'low') });
    return arr;
  });
  // Mot utilisable comme réponse ou comme mauvaise réponse : jamais le 1er mot de la phrase ; années, noms propres (4 lettres et +), mots de 6 lettres et +
  const eligible = (t, idx) => {
    if (idx === 0) return false;
    if (t.kind === 'num') return t.w.length === 4;
    if (FR_STOP.has(t.key)) return false;
    return t.kind === 'cap' ? t.w.length >= 4 : t.w.length >= 6;
  };
  const vocab = new Map();
  toks.forEach((arr) => arr.forEach((t, idx) => {
    if (!eligible(t, idx)) return;
    const k = t.kind + ':' + t.key;
    const v = vocab.get(k);
    if (v) v.n++; else vocab.set(k, { w: t.w, key: t.key, kind: t.kind, n: 1 });
  }));
  const vocabList = Array.from(vocab.values());
  const out = [];
  for (const si of shuffle(sentences.map((_, i) => i))) {
    if (out.length >= COURSE_QUIZ_SIZE) break;
    const arr = toks[si], s = sentences[si];
    const sentKeys = new Set(arr.map((t) => t.key));
    const counts = {};
    arr.forEach((t) => { counts[t.key] = (counts[t.key] || 0) + 1; });
    const cands = shuffle(arr.map((t, idx) => ({ t, idx })).filter((x) => eligible(x.t, x.idx) && counts[x.t.key] === 1));
    for (const c of cands) {
      const ans = { w: c.t.w, key: c.t.key, kind: c.t.kind };
      const d = localDistractors(vocabList, ans, sentKeys);
      if (d.length < 3) continue;
      const blanked = s.slice(0, c.t.i) + '_____' + s.slice(c.t.i + c.t.w.length);
      const choices = shuffle([ans.w].concat(d));
      out.push({ question_text: 'Complétez ce passage du syllabus : « ' + blanked + ' »', choices, correct_choice_index: choices.indexOf(ans.w) });
      break;
    }
  }
  if (out.length < 8) throw new Error('syllabus trop court ou trop pauvre pour générer un test (' + out.length + ' questions possibles)');
  return shuffle(out);
}

async function savePersoQuestions(courseId, list) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rows = [];
    for (const q of list) {
      const r = await client.query(
        "INSERT INTO ebk_questions (course_id, question_text, choices, correct_choice_index, source) VALUES ($1,$2,$3,$4,'ia-perso') RETURNING id, question_text, choices",
        [courseId, q.question_text, JSON.stringify(q.choices), q.correct_choice_index]
      );
      rows.push(r.rows[0]);
    }
    await client.query('COMMIT');
    return rows;
  } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
}

// ---------- Fiabilité des tests : plus d'erreur « test expiré » à cause d'un double envoi, d'une réponse perdue ou d'une double demande ----------
const quizLocks = new Map();

// Résultat déjà corrigé de ce test (double clic, réponse perdue sur réseau faible, renvoi automatique du navigateur) : on le redonne tel quel
async function quizResultFor(sessionId, userId, courseId) {
  if (!sessionId) return null;
  try {
    const r = (await pool.query(
      'SELECT result FROM ebk_quiz_sessions WHERE id=$1 AND user_id=$2 AND course_id IS NOT DISTINCT FROM $3::int AND result IS NOT NULL',
      [sessionId, userId, courseId]
    )).rows[0];
    return r ? r.result : null;
  } catch (e) { return null; }
}
async function saveQuizResult(id, out) {
  try { await pool.query('UPDATE ebk_quiz_sessions SET result=$2 WHERE id=$1', [id, JSON.stringify(out)]); }
  catch (e) { console.error('[ebk] résultat du test non gardé :', e.message); }
}

// Ouvre le test d'un étudiant : une seule session à la fois par étudiant et par cours, même si deux demandes arrivent en même temps
function openQuizSession(userId, sessionId, courseId, questions) {
  const key = userId + ':' + courseId;
  const ids = JSON.stringify(questions.map((q) => q.id));
  const run = async () => {
    // Même test demandé deux fois en quelques secondes : on redonne la même session
    const same = (await pool.query(
      "SELECT id FROM ebk_quiz_sessions WHERE user_id=$1 AND course_id=$2 AND used=false AND question_ids=$3::jsonb AND created_at > now() - interval '60 seconds' ORDER BY id DESC LIMIT 1",
      [userId, courseId, ids]
    )).rows[0];
    if (same) return same.id;
    // Anti-triche : les anciens tests ouverts de cet étudiant pour ce cours deviennent inutilisables
    await pool.query('UPDATE ebk_quiz_sessions SET used=true WHERE user_id=$1 AND course_id=$2 AND used=false', [userId, courseId]);
    const s = (await pool.query(
      'INSERT INTO ebk_quiz_sessions (user_id, session_id, course_id, question_ids) VALUES ($1,$2,$3,$4) RETURNING id',
      [userId, sessionId, courseId, ids]
    )).rows[0];
    return s.id;
  };
  const prev = quizLocks.get(key) || Promise.resolve();
  const mine = prev.then(run, run);
  quizLocks.set(key, mine.then(() => {}, () => {}));
  return mine;
}

router.get('/courses/:id/quiz', wrap(async (req, res) => {
  const a = await accessCourse(req, res);
  if (!a) return;
  if (a.passed) return res.status(403).json({ message: 'Vous avez déjà réussi ce test.' });
  // Pas de syllabus exploitable : pas de test
  if (String(a.course.syllabus_text || '').trim().length < SYLLABUS_MIN) {
    return res.status(503).json({ message: 'Le test de ce cours n\'est pas encore disponible : son syllabus n\'a pas encore été publié.' });
  }
  // Test déjà ouvert et non soumis depuis moins de 30 min : on le redonne (pas de nouvelle génération à chaque clic ou rafraîchissement)
  const openQuiz = (await pool.query(
    "SELECT id, question_ids FROM ebk_quiz_sessions WHERE user_id=$1 AND course_id=$2 AND used=false AND created_at > now() - interval '30 minutes' ORDER BY id DESC LIMIT 1",
    [req.user.id, a.course.id]
  )).rows[0];
  if (openQuiz && REUSE_OPEN_QUIZ) {
    const rows = (await pool.query('SELECT id, question_text, choices FROM ebk_questions WHERE id = ANY($1::int[])', [openQuiz.question_ids])).rows;
    const byId = new Map(rows.map((q) => [q.id, q]));
    const again = openQuiz.question_ids.map((qid) => byId.get(qid)).filter(Boolean);
    if (again.length && again.length === openQuiz.question_ids.length) return res.json({ session_id: openQuiz.id, questions: again });
  }
  // Questions uniques générées pour cet étudiant à partir du syllabus ; en cas d'échec de l'IA, repli sur les questions déjà en base
  const persoKey = req.user.id + ':' + a.course.id;
  let pending = persoInflight.get(persoKey);
  if (!pending) {
    pending = generatePersoQuestions(a.course)
      .catch(async (e) => {
        console.error('[ebk] IA indisponible :', e.message);
        // D'abord des questions déjà produites par l'IA pour ce cours ; le test « texte à trous » n'est que l'ultime recours
        const old = (await pool.query("SELECT question_text, choices, correct_choice_index FROM ebk_questions WHERE course_id=$1 AND source IN ('ia','ia-perso') ORDER BY random() LIMIT $2", [a.course.id, COURSE_QUIZ_SIZE])).rows;
        if (old.length >= COURSE_QUIZ_SIZE) return old;
        return generateLocalQuestions(a.course);
      })
      .then((list) => savePersoQuestions(a.course.id, list));
    persoInflight.set(persoKey, pending);
    pending.then(() => persoInflight.delete(persoKey), () => persoInflight.delete(persoKey));
  }
  let questions;
  try { questions = await pending; }
  catch (err) {
    console.error('[ebk] test personnalisé :', err.message);
    questions = (await pool.query('SELECT id, question_text, choices FROM ebk_questions WHERE course_id=$1 ORDER BY random() LIMIT $2', [a.course.id, COURSE_QUIZ_SIZE])).rows;
  }
  if (!questions.length) return res.status(503).json({ message: 'Le test de ce cours est momentanément indisponible. Réessayez dans quelques minutes.' });
  // Anti-triche conservée (un ancien test ouvert devient inutilisable), mais une double demande donne la même session
  const sessionId = await openQuizSession(req.user.id, a.session.id, a.course.id, questions);
  res.json({ session_id: sessionId, questions });
}));

router.post('/courses/:id/quiz', wrap(async (req, res) => {
  const a = await accessCourse(req, res);
  if (!a) return;
  // Test déjà corrigé (double clic, réponse perdue, renvoi automatique) : même résultat, jamais d'erreur
  const done = await quizResultFor(req.body.session_id, req.user.id, a.course.id);
  if (done) return res.json(done);
  if (a.passed) return res.status(403).json({ message: 'Vous avez déjà réussi ce test.' });
  const s = (await pool.query(
    'UPDATE ebk_quiz_sessions SET used=true WHERE id=$1 AND user_id=$2 AND course_id=$3 AND used=false RETURNING *',
    [req.body.session_id, req.user.id, a.course.id]
  )).rows[0];
  if (!s) return res.status(400).json({ message: 'Ce test a expiré ou a déjà été soumis. Rouvrez le test pour obtenir de nouvelles questions.' });
  const ids = s.question_ids;
  const questions = (await pool.query('SELECT id, question_text, choices, correct_choice_index FROM ebk_questions WHERE id = ANY($1::int[])', [ids])).rows;
  const { correct, total, score, wrong } = gradeQuiz(questions, ids, req.body.answers);
  const passed = score >= PASS_THRESHOLD;
  const percent = Math.round(score * 100);
  await pool.query('INSERT INTO ebk_attempts (user_id, session_id, course_id, passed, score) VALUES ($1,$2,$3,$4,$5)', [req.user.id, a.session.id, a.course.id, passed, percent]);
  const next = a.courses[a.idx + 1];
  const out = { passed, score: percent, correct, total, wrong, next_course_id: passed && next ? next.id : null };
  await saveQuizResult(s.id, out);
  res.json(out);
}));

// Grand test : tirage équilibré entre tous les cours de la session
router.get('/grand-quiz', wrap(async (req, res) => {
  const st = await studentState(req.user.id);
  if (!st.student) return res.status(403).json({ message: 'Inscrivez-vous d\'abord.' });
  if (!st.all_passed) return res.status(403).json({ message: 'Réussissez d\'abord les tests de tous les cours.' });
  if (st.certificate) return res.status(403).json({ message: 'Vous avez déjà réussi le grand test.' });
  const rows = (await pool.query(
    'SELECT q.id, q.course_id, q.question_text, q.choices FROM ebk_questions q JOIN ebk_courses c ON c.id = q.course_id WHERE c.session_id=$1', [st.session.id]
  )).rows;
  const byCourse = {};
  shuffle(rows).forEach((q) => { (byCourse[q.course_id] = byCourse[q.course_id] || []).push(q); });
  const lists = Object.values(byCourse);
  const picked = [];
  while (picked.length < GRAND_QUIZ_SIZE && lists.some((l) => l.length)) {
    for (const l of lists) { if (l.length && picked.length < GRAND_QUIZ_SIZE) picked.push(l.pop()); }
  }
  if (!picked.length) return res.status(503).json({ message: 'Les questions du grand test sont en cours de préparation.' });
  const questions = shuffle(picked).map(({ id, question_text, choices }) => ({ id, question_text, choices }));
  const s = (await pool.query(
    'INSERT INTO ebk_quiz_sessions (user_id, session_id, course_id, question_ids) VALUES ($1,$2,NULL,$3) RETURNING id',
    [req.user.id, st.session.id, JSON.stringify(questions.map((q) => q.id))]
  )).rows[0];
  res.json({ session_id: s.id, questions });
}));

router.post('/grand-quiz', wrap(async (req, res) => {
  const st = await studentState(req.user.id);
  const doneGrand = await quizResultFor(req.body.session_id, req.user.id, null);
  if (doneGrand) return res.json(doneGrand);
  if (!st.student || !st.all_passed) return res.status(403).json({ message: 'Réussissez d\'abord les tests de tous les cours.' });
  if (st.certificate) return res.status(403).json({ message: 'Vous avez déjà réussi le grand test.' });
  const s = (await pool.query(
    'UPDATE ebk_quiz_sessions SET used=true WHERE id=$1 AND user_id=$2 AND course_id IS NULL AND used=false RETURNING *',
    [req.body.session_id, req.user.id]
  )).rows[0];
  if (!s) return res.status(400).json({ message: 'Ce test a expiré ou a déjà été soumis. Rouvrez le test pour obtenir de nouvelles questions.' });
  const ids = s.question_ids;
  const questions = (await pool.query('SELECT id, question_text, choices, correct_choice_index FROM ebk_questions WHERE id = ANY($1::int[])', [ids])).rows;
  const { correct, total, score, wrong } = gradeQuiz(questions, ids, req.body.answers);
  const passed = score >= PASS_THRESHOLD;
  const percent = Math.round(score * 100);
  await pool.query('INSERT INTO ebk_attempts (user_id, session_id, course_id, passed, score) VALUES ($1,$2,NULL,$3,$4)', [req.user.id, st.session.id, passed, percent]);
  if (passed) {
    const startRow = (await pool.query('SELECT started_at, confirmed_at, created_at FROM ebk_students WHERE user_id=$1 AND session_id=$2', [req.user.id, st.session.id])).rows[0] || {};
    const started = startRow.started_at || startRow.confirmed_at || startRow.created_at || new Date();
    for (let i = 0; i < 5; i++) {
      try {
        await pool.query(
          'INSERT INTO ebk_certificates (user_id, session_id, full_name, code, score, started_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id, session_id) DO NOTHING',
          [req.user.id, st.session.id, st.student.full_name, newCode(new Date().getUTCFullYear()), percent, started]
        );
        break;
      } catch (e) { if (i === 4) throw e; }
    }
  }
  const outGrand = { passed, score: percent, correct, total, wrong };
  await saveQuizResult(s.id, outGrand);
  res.json(outGrand);
}));

router.get('/certificate-link', wrap(async (req, res) => {
  const session = await openSession();
  const cert = session ? (await pool.query('SELECT 1 FROM ebk_certificates WHERE user_id=$1 AND session_id=$2', [req.user.id, session.id])).rows[0] : null;
  if (!cert) return res.status(403).json({ message: 'Le brevet n\'est pas encore disponible.' });
  const t = jwt.sign({ userId: req.user.id, sessionId: session.id, purpose: 'ebk-certificate' }, JWT_SECRET, { expiresIn: '10m' });
  res.json({ url: `/api/ebk/certificate?token=${t}` });
}));

// ---------- Administration (administrateur complet uniquement) ----------
const admin = express.Router();
router.use('/admin', requireAdmin, admin);

function buildUpdate(table, id, body, fields) {
  const sets = [], vals = [];
  fields.forEach((f) => { if (body[f] !== undefined) { vals.push(body[f]); sets.push(`${f}=$${vals.length}`); } });
  if (!sets.length) return null;
  vals.push(id);
  return { sql: `UPDATE ${table} SET ${sets.join(', ')} WHERE id=$${vals.length} RETURNING *`, vals };
}
const STATUSES = ['terminee', 'a_venir', 'en_cours'];

admin.get('/overview', wrap(async (req, res) => {
  const sessions = (await pool.query(
    `SELECT s.*,
            (SELECT COUNT(*)::int FROM ebk_courses c WHERE c.session_id = s.id) AS courses_count,
            (SELECT COUNT(*)::int FROM ebk_students st WHERE st.session_id = s.id) AS students_count,
            (SELECT COUNT(*)::int FROM ebk_certificates ce WHERE ce.session_id = s.id) AS certificates_count
       FROM ebk_sessions s ORDER BY position, id`
  )).rows;
  const pending = (await pool.query("SELECT COUNT(*)::int AS n FROM ebk_students WHERE payment_status='en_attente'")).rows[0].n;
  res.json({ sessions, settings: await getSettings(), ia_ready: !!process.env.MISTRAL_API_KEY, pending_payments: pending });
}));

admin.post('/sessions', wrap(async (req, res) => {
  const b = req.body;
  if (!cleanName(b.title)) return res.status(400).json({ message: 'Titre requis' });
  const pos = (await pool.query('SELECT COALESCE(MAX(position),0)+1 AS p FROM ebk_sessions')).rows[0].p;
  const price = b.price_usd === '' || b.price_usd == null ? null : Number(b.price_usd);
  const r = await pool.query(
    'INSERT INTO ebk_sessions (title, period_label, status, description, position, price_usd) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *',
    [cleanName(b.title), b.period_label || null, STATUSES.includes(b.status) ? b.status : 'a_venir', b.description || null, pos, Number.isFinite(price) ? price : null]
  );
  res.status(201).json(r.rows[0]);
}));

admin.put('/sessions/:id', wrap(async (req, res) => {
  const b = { ...req.body };
  if (b.status !== undefined && !STATUSES.includes(b.status)) return res.status(400).json({ message: 'Statut invalide' });
  ['registration_open', 'classroom_open'].forEach((k) => { if (b[k] !== undefined) b[k] = !!b[k]; });
  ['starts_at', 'ends_at'].forEach((k) => { if (b[k] !== undefined) { const d = b[k] ? new Date(b[k]) : null; b[k] = d && !isNaN(d) ? d.toISOString() : null; } });
  if (b.starts_at && b.ends_at && new Date(b.ends_at) < new Date(b.starts_at)) return res.status(400).json({ message: 'La fin de la session doit être après son début.' });
  // Date de début dans le futur : l'ouverture automatique est (re)programmée ; dans le passé : on ne rouvre rien tout seul
  if (b.starts_at !== undefined) b.opened_notified = !!(b.starts_at && new Date(b.starts_at) <= new Date());
  if (b.price_usd !== undefined) { const p = b.price_usd === '' || b.price_usd === null ? null : Number(b.price_usd); b.price_usd = Number.isFinite(p) && p >= 0 ? p : null; }
  if (b.classroom_open === true) await pool.query('UPDATE ebk_sessions SET classroom_open=false WHERE id<>$1', [req.params.id]);
  const u = buildUpdate('ebk_sessions', req.params.id, b, ['title', 'period_label', 'status', 'description', 'registration_open', 'classroom_open', 'position', 'price_usd', 'starts_at', 'ends_at', 'opened_notified']);
  if (!u) return res.status(400).json({ message: 'Rien à modifier' });
  const r = await pool.query(u.sql, u.vals);
  if (!r.rows[0]) return res.status(404).json({ message: 'Session introuvable' });
  res.json(r.rows[0]);
}));

admin.delete('/sessions/:id', wrap(async (req, res) => {
  await pool.query('DELETE FROM ebk_sessions WHERE id=$1', [req.params.id]);
  res.status(204).end();
}));

admin.get('/courses', wrap(async (req, res) => {
  const r = await pool.query(
    `SELECT c.id, c.position, c.title, c.teacher, c.youtube_url, (COALESCE(length(c.syllabus_text),0) > 0) AS has_text, (c.syllabus_file IS NOT NULL) AS has_file,
            (SELECT COUNT(*)::int FROM ebk_questions q WHERE q.course_id = c.id AND q.source <> 'ia-perso') AS questions_count
       FROM ebk_courses c WHERE c.session_id=$1 ORDER BY c.position, c.id`, [req.query.session_id]
  );
  res.json(r.rows);
}));

admin.get('/courses/:id', wrap(async (req, res) => {
  const c = (await pool.query('SELECT id, session_id, position, title, teacher, description, youtube_url, syllabus_text, syllabus_url, syllabus_filename, (syllabus_file IS NOT NULL) AS has_file FROM ebk_courses WHERE id=$1', [req.params.id])).rows[0];
  if (!c) return res.status(404).json({ message: 'Cours introuvable' });
  const questions = (await pool.query('SELECT id, question_text, choices, correct_choice_index, source FROM ebk_questions WHERE course_id=$1 AND source <> \'ia-perso\' ORDER BY id', [c.id])).rows;
  res.json({ course: c, questions });
}));

admin.post('/courses', wrap(async (req, res) => {
  const b = req.body;
  if (!cleanName(b.title) || !b.session_id) return res.status(400).json({ message: 'Session et titre requis' });
  const pos = (await pool.query('SELECT COALESCE(MAX(position),0)+1 AS p FROM ebk_courses WHERE session_id=$1', [b.session_id])).rows[0].p;
  const r = await pool.query(
    'INSERT INTO ebk_courses (session_id, position, title, teacher, description, youtube_url) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, title',
    [b.session_id, pos, cleanName(b.title), b.teacher || null, b.description || null, b.youtube_url || null]
  );
  res.status(201).json(r.rows[0]);
}));

admin.put('/courses/:id', wrap(async (req, res) => {
  const u = buildUpdate('ebk_courses', req.params.id, req.body, ['title', 'teacher', 'description', 'youtube_url', 'syllabus_text', 'syllabus_url']);
  if (!u) return res.status(400).json({ message: 'Rien à modifier' });
  const r = await pool.query(u.sql, u.vals);
  if (!r.rows[0]) return res.status(404).json({ message: 'Cours introuvable' });
  res.json({ ok: true });
}));

admin.delete('/courses/:id', wrap(async (req, res) => {
  await pool.query('DELETE FROM ebk_courses WHERE id=$1', [req.params.id]);
  res.status(204).end();
}));

admin.post('/courses/:id/move', wrap(async (req, res) => {
  const c = (await pool.query('SELECT session_id FROM ebk_courses WHERE id=$1', [req.params.id])).rows[0];
  if (!c) return res.status(404).json({ message: 'Cours introuvable' });
  const ids = (await pool.query('SELECT id FROM ebk_courses WHERE session_id=$1 ORDER BY position, id', [c.session_id])).rows.map((r) => r.id);
  const i = ids.indexOf(Number(req.params.id));
  const j = req.body.dir === 'up' ? i - 1 : i + 1;
  if (i < 0 || j < 0 || j >= ids.length) return res.json({ ok: true });
  [ids[i], ids[j]] = [ids[j], ids[i]];
  for (let k = 0; k < ids.length; k++) await pool.query('UPDATE ebk_courses SET position=$1 WHERE id=$2', [k + 1, ids[k]]);
  res.json({ ok: true });
}));

// Import du syllabus depuis un fichier (PDF, Word ou texte) : le texte est extrait et le fichier d'origine est conservé
async function extractText(file) {
  const name = (file.originalname || '').toLowerCase();
  let text;
  if (name.endsWith('.pdf')) text = (await require('pdf-parse')(file.buffer)).text;
  else if (name.endsWith('.docx')) text = (await require('mammoth').extractRawText({ buffer: file.buffer })).value;
  else text = file.buffer.toString('utf8');
  return String(text || '').replace(/\r/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
if (multer) {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
  admin.post('/courses/:id/syllabus-file', upload.single('file'), wrap(async (req, res) => {
    if (!req.file) return res.status(400).json({ message: 'Aucun fichier reçu' });
    const name = (req.file.originalname || '').toLowerCase();
    const keep = name.endsWith('.pdf') || name.endsWith('.docx');
    let text;
    try { text = await extractText(req.file); }
    catch (e) { return res.status(400).json({ message: 'Impossible de lire ce fichier : ' + e.message }); }
    await pool.query(
      'UPDATE ebk_courses SET syllabus_text=$1, syllabus_file=$2, syllabus_filename=$3 WHERE id=$4',
      [text, keep ? req.file.buffer : null, keep ? req.file.originalname : null, req.params.id]
    );
    res.json({ ok: true, characters: text.length });
  }));
}

// Questions : ajout manuel, suppression, génération automatique à partir du syllabus
admin.post('/courses/:id/questions', wrap(async (req, res) => {
  const { question_text, choices, correct_choice_index } = req.body;
  const ch = Array.isArray(choices) ? choices.map((c) => String(c || '').trim()).filter(Boolean) : [];
  if (!cleanName(question_text) || ch.length < 2 || !Number.isInteger(correct_choice_index) || correct_choice_index < 0 || correct_choice_index >= ch.length) {
    return res.status(400).json({ message: 'Question, au moins 2 propositions et la bonne réponse sont requises.' });
  }
  await pool.query('INSERT INTO ebk_questions (course_id, question_text, choices, correct_choice_index, source) VALUES ($1,$2,$3,$4,\'manuel\')', [req.params.id, cleanName(question_text), JSON.stringify(ch), correct_choice_index]);
  res.status(201).json({ ok: true });
}));

admin.delete('/questions/:id', wrap(async (req, res) => {
  await pool.query('DELETE FROM ebk_questions WHERE id=$1', [req.params.id]);
  res.status(204).end();
}));

async function callMistral(prompt) {
  const response = await fetch('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.MISTRAL_API_KEY}` },
    body: JSON.stringify({ model: 'mistral-small-latest', max_tokens: 7000, temperature: 0.5, messages: [{ role: 'user', content: prompt }] }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || (data.error && data.error.message) || 'Erreur du service IA');
  let raw = ((data.choices && data.choices[0] && data.choices[0].message.content) || '{}').trim();
  raw = raw.replace(/^```(json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(raw); }
  catch (e) { const m = raw.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]); throw new Error('Réponse IA non exploitable'); }
}
const callWithRetry = async (p) => { try { return await callMistral(p); } catch (e) { return await callMistral(p); } };
const normText = (t) => String(t).toLowerCase().replace(/[^a-zà-ÿ0-9]+/g, ' ').trim();
function validQuestion(q) {
  return q && typeof q.question_text === 'string' && q.question_text.length > 8 && Array.isArray(q.choices) && q.choices.length >= 3
    && q.choices.every((c) => typeof c === 'string' && c.trim()) && Number.isInteger(q.correct_choice_index) && q.correct_choice_index >= 0 && q.correct_choice_index < q.choices.length;
}
function shuffleChoices(q) {
  const choices = shuffle(q.choices);
  const idx = choices.indexOf(q.choices[q.correct_choice_index]);
  return { question_text: q.question_text.trim(), choices, correct_choice_index: idx >= 0 ? idx : 0 };
}

admin.post('/courses/:id/generate', wrap(async (req, res) => {
  if (!process.env.MISTRAL_API_KEY) return res.status(400).json({ message: 'La génération automatique n\'est pas activée (clé MISTRAL_API_KEY absente sur Render). Vous pouvez ajouter les questions à la main.' });
  const course = (await pool.query('SELECT id, title, syllabus_text FROM ebk_courses WHERE id=$1', [req.params.id])).rows[0];
  if (!course) return res.status(404).json({ message: 'Cours introuvable' });
  const text = String(course.syllabus_text || '').trim();
  if (text.length < 500) return res.status(400).json({ message: 'Le syllabus est vide ou trop court : ajoutez d\'abord son texte ou son fichier.' });
  const chunks = [];
  for (let i = 0; i < text.length && chunks.length < 3; i += 12000) chunks.push(text.slice(i, i + 12000));
  const perChunk = Math.ceil(POOL_TARGET / chunks.length);
  const list = [], seen = new Set();
  for (const chunk of chunks) {
    const prompt = `Voici un extrait du syllabus d'un cours d'école biblique intitulé « ${course.title} ».

TEXTE :
${chunk}

Tâche : génère exactement ${perChunk} questions à choix multiples (4 propositions chacune) qui testent la compréhension de ce texte, en couvrant tous ses passages. Elles doivent être STRICTEMENT et ENTIÈREMENT fondées sur ce texte : rien d'extérieur au syllabus.

Règles impératives :
- Chaque question porte sur un point DIFFÉRENT (aucun doublon).
- Les 3 mauvaises réponses sont des affirmations plausibles inspirées du texte, jamais absurdes.
- Une seule bonne réponse, sans ambiguïté.
- Réponds UNIQUEMENT avec un objet JSON de cette forme exacte, sans aucun texte autour :
{"questions":[{"question_text":"...","choices":["...","...","...","..."],"correct_choice_index":0}]}`;
    const out = await callWithRetry(prompt);
    for (const q of (out.questions || [])) {
      if (!validQuestion(q) || seen.has(normText(q.question_text))) continue;
      seen.add(normText(q.question_text));
      list.push(shuffleChoices(q));
    }
  }
  if (list.length < COURSE_QUIZ_SIZE) return res.status(502).json({ message: `Seulement ${list.length} questions valides ont été produites. Réessayez, ou complétez à la main.` });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("DELETE FROM ebk_questions WHERE course_id=$1 AND source='ia'", [course.id]);
    for (const q of list) {
      await client.query("INSERT INTO ebk_questions (course_id, question_text, choices, correct_choice_index, source) VALUES ($1,$2,$3,$4,'ia')", [course.id, q.question_text, JSON.stringify(q.choices), q.correct_choice_index]);
    }
    await client.query('COMMIT');
  } catch (err) { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
  res.json({ generated: list.length });
}));

admin.get('/students', wrap(async (req, res) => {
  const r = await pool.query(
    `SELECT st.id, st.full_name, st.created_at, st.payment_status, st.whatsapp, st.session_id, u.email, s.title AS session_title, s.starts_at,
            (SELECT COUNT(DISTINCT a.course_id)::int FROM ebk_attempts a WHERE a.user_id = st.user_id AND a.session_id = st.session_id AND a.course_id IS NOT NULL AND a.passed) AS courses_passed,
            (SELECT COUNT(*)::int FROM ebk_courses c WHERE c.session_id = st.session_id) AS courses_total,
            (SELECT ce.code FROM ebk_certificates ce WHERE ce.user_id = st.user_id AND ce.session_id = st.session_id) AS certificate_code
       FROM ebk_students st JOIN users u ON u.id = st.user_id JOIN ebk_sessions s ON s.id = st.session_id
      ORDER BY st.created_at DESC`
  );
  res.json(r.rows);
}));

// Paiements : l'administration consulte la capture puis confirme (ou refuse) l'inscription
admin.get('/payments', wrap(async (req, res) => {
  const r = await pool.query(
    `SELECT st.id, st.full_name, st.payment_status, st.payment_note, st.created_at, st.confirmed_at, st.whatsapp,
            (st.payment_proof IS NOT NULL) AS has_proof, u.email, s.title AS session_title, s.price_usd
       FROM ebk_students st JOIN users u ON u.id = st.user_id JOIN ebk_sessions s ON s.id = st.session_id
      ORDER BY (st.payment_status = 'en_attente') DESC, st.created_at DESC`
  );
  res.json(r.rows);
}));

admin.get('/students/:id/proof', wrap(async (req, res) => {
  const r = (await pool.query('SELECT payment_proof, payment_proof_mime FROM ebk_students WHERE id=$1', [req.params.id])).rows[0];
  if (!r || !r.payment_proof) return res.status(404).json({ message: 'Aucune capture reçue' });
  res.setHeader('Content-Type', PROOF_MIME.test(r.payment_proof_mime || '') ? r.payment_proof_mime : 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(r.payment_proof);
}));

admin.post('/students/:id/payment', wrap(async (req, res) => {
  const status = req.body.status;
  if (!['confirme', 'refuse', 'en_attente'].includes(status)) return res.status(400).json({ message: 'Statut invalide' });
  const note = status === 'refuse' ? String(req.body.note || '').slice(0, 500) || null : null;
  const r = await pool.query(
    `UPDATE ebk_students SET payment_status=$1::text, payment_note=$2,
            confirmed_at = CASE WHEN $1::text = 'confirme' THEN COALESCE(confirmed_at, now()) ELSE confirmed_at END
      WHERE id=$3 RETURNING id`, [status, note, req.params.id]
  );
  if (!r.rows[0]) return res.status(404).json({ message: 'Inscription introuvable' });
  res.json({ ok: true });
}));

admin.get('/certificates', wrap(async (req, res) => {
  const r = await pool.query(
    `SELECT ce.code, ce.full_name, ce.score, ce.issued_at, u.email, s.title AS session_title
       FROM ebk_certificates ce JOIN users u ON u.id = ce.user_id JOIN ebk_sessions s ON s.id = ce.session_id
      ORDER BY ce.issued_at DESC`
  );
  res.json(r.rows);
}));

admin.put('/settings', wrap(async (req, res) => {
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (req.body[key] === undefined) continue;
    await pool.query('INSERT INTO ebk_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', [key, String(req.body[key]).slice(0, 4000)]);
  }
  res.json(await getSettings());
}));

module.exports = router;
