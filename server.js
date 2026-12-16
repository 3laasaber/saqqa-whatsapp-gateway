// بوابة واتساب لنظام كاشير السقا للأدوات المنزلية
// تسجيل دخول بمسح QR (زي واتساب ويب) + طابور إرسال بنظام حماية من الحظر
//
// التشغيل:  npm install  ثم  npm start
// الإعدادات كلها من متغيرات البيئة (انظر .env.example)

import express from 'express';
import cors from 'cors';
import QRCode from 'qrcode';
import pino from 'pino';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} from '@whiskeysockets/baileys';

const PORT = Number(process.env.PORT || 3900);
const TOKEN = process.env.WA_TOKEN || '';
if (TOKEN.length < 32 || TOKEN === 'saqqa-secret') {
  throw new Error('WA_TOKEN must be a unique secret of at least 32 characters');
}
const AUTH_DIR = process.env.AUTH_DIR || 'auth';
const allowedOrigins = new Set((process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean));

const MIN_DELAY = Number(process.env.MIN_DELAY_SEC || 25); // أقل تأخير بين رسالتين (ثانية)
const MAX_DELAY = Number(process.env.MAX_DELAY_SEC || 70); // أقصى تأخير
const DAILY_CAP = Number(process.env.DAILY_CAP || 150); // حد أقصى يومي
const HOUR_START = Number(process.env.HOUR_START || 9); // بداية ساعات الإرسال
const HOUR_END = Number(process.env.HOUR_END || 22); // نهاية ساعات الإرسال

const logger = pino({ level: 'warn' });
const app = express();
app.disable('x-powered-by');
app.use(cors({ origin(origin, cb) { cb(null, !origin || allowedOrigins.has(origin)); } }));
app.use(express.json({ limit: '32kb' }));
app.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

let sock = null;
let lastQr = '';
let connected = false;
let meNumber = '';
const queue = [];
let sentToday = 0;
let sentDate = new Date().toDateString();
let working = false;

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  if (h === `Bearer ${TOKEN}`) return next();
  res.status(401).json({ error: 'unauthorized' });
}

async function startSock() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ['Saqqa POS', 'Chrome', '1.0'],
    syncFullHistory: false,
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) lastQr = qr;
    if (connection === 'open') {
      connected = true;
      lastQr = '';
      meNumber = (sock.user?.id || '').split(':')[0];
      console.log('WhatsApp connected');
      void worker();
    }
    if (connection === 'close') {
      connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log('⚠️ الاتصال اتقفل، كود:', code);
      if (code !== DisconnectReason.loggedOut) {
        setTimeout(() => startSock().catch(() => process.exit(1)), 5000); // إعادة اتصال تلقائي
      } else {
        console.log('🚪 تم تسجيل الخروج — امسح QR جديد');
      }
    }
  });
}

function withinHours() {
  const h = new Date().getHours();
  return h >= HOUR_START && h < HOUR_END;
}

function resetDaily() {
  const today = new Date().toDateString();
  if (today !== sentDate) {
    sentDate = today;
    sentToday = 0;
  }
}

const rand = (min, max) => Math.floor(min + Math.random() * (max - min));

async function worker() {
  if (working) return;
  working = true;
  while (queue.length) {
    resetDaily();
    if (!connected) break;
    if (!withinHours()) {
      console.log('🌙 خارج ساعات الإرسال — الرسائل مستنية للصبح');
      setTimeout(worker, 10 * 60 * 1000);
      working = false;
      return;
    }
    if (sentToday >= DAILY_CAP) {
      console.log('📊 وصلنا للحد اليومي — الباقي هيتبعت بكرة');
      setTimeout(worker, 60 * 60 * 1000);
      working = false;
      return;
    }
    const job = queue.shift();
    try {

      const jid = job.phone + '@s.whatsapp.net';
      const check = await sock.onWhatsApp(job.phone);
      if (!check || !check.length || !check[0].exists) {
        console.log('Recipient unavailable');
        continue;
      }

      await sock.sendMessage(check[0].jid || jid, { text: job.message });
      sentToday++;
      console.log('Message sent');
    } catch (e) {
      console.log('❌ فشل إرسال:', e.message);
      if (job.retries === undefined) job.retries = 0;
      if (job.retries < 2) {
        job.retries++;
        queue.push(job);
      }
    }
    if (queue.length) {
      await new Promise((r) => setTimeout(r, rand(MIN_DELAY * 1000, MAX_DELAY * 1000)));
    }
  }
  working = false;
}

app.get('/healthz', (req, res) => res.json({ ok: true }));

app.get('/status', auth, (req, res) => {
  resetDaily();
  res.json({
    connected,
    me: meNumber,
    queue: queue.length,
    sentToday,
    dailyCap: DAILY_CAP,
    hours: `${HOUR_START}-${HOUR_END}`,
  });
});

app.get('/qr', auth, async (req, res) => {
  if (connected) return res.json({ connected: true });
  if (!lastQr) return res.json({ qr: '' });
  const dataUrl = await QRCode.toDataURL(lastQr, { width: 300 });
  res.json({ qr: dataUrl });
});

app.post('/send', auth, (req, res) => {
  const { phone, message } = req.body || {};
  if (!phone || !message) return res.status(400).json({ error: 'phone و message مطلوبين' });
  if (!connected) return res.status(503).json({ error: 'الواتساب غير متصل' });
  if (typeof phone !== 'string' || !/^\d{8,15}$/.test(phone) || typeof message !== 'string' || message.length > 4000) return res.status(400).json({ error: 'invalid phone or message' });
  if (queue.length >= 200) return res.status(429).json({ error: 'queue full' });
  queue.push({ phone, message });
  worker();
  res.json({ queued: true, position: queue.length });
});

app.post('/logout', auth, async (req, res) => {
  try {
    await sock?.logout();
  } catch {}
  connected = false;
  res.json({ ok: true });
});

app.listen(PORT, () => {
  console.log(`🚀 بوابة واتساب السقا شغالة على http://localhost:${PORT}`);
  console.log(`🛡️ الحماية: تأخير ${MIN_DELAY}-${MAX_DELAY}ث | حد يومي ${DAILY_CAP} | ساعات ${HOUR_START}-${HOUR_END}`);
  startSock().catch(e => { console.error('WhatsApp startup failed:', e.message); process.exit(1); });
});
