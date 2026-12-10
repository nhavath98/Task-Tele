require('dotenv').config();
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cron = require('node-cron');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const {
  SUPABASE_URL,
  SUPABASE_SERVICE_KEY,
  JWT_SECRET,
  TELEGRAM_BOT_TOKEN,
  PORT = 3000,
} = process.env;

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY || !JWT_SECRET) {
  console.error('Missing SUPABASE_URL, SUPABASE_SERVICE_KEY or JWT_SECRET');
  process.exit(1);
}

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });
const app = express();
app.use(express.json({ limit: '50kb' }));
app.use(express.static('public'));

const DEFAULT_TZ = 'Asia/Phnom_Penh';
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/* ---------- helpers ---------- */
function nowIn(tz) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(new Date());
  const o = {};
  parts.forEach((p) => (o[p.type] = p.value));
  return {
    date: `${o.year}-${o.month}-${o.day}`,
    dow: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(o.weekday),
    minutes: Number(o.hour) * 60 + Number(o.minute),
  };
}
const toMin = (t) => { const [h, m] = t.split(':'); return Number(h) * 60 + Number(m); };
const hhmm = (t) => (t ? t.slice(0, 5) : null);
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e);
  res.status(500).json({ error: 'Server error' });
});

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  try {
    req.user = jwt.verify(h.replace('Bearer ', ''), JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Please log in again' });
  }
}
const sign = (u) => jwt.sign({ id: u.id, username: u.username }, JWT_SECRET, { expiresIn: '30d' });

/* ---------- Telegram ---------- */
let botUsername = null;
async function tg(method, body = {}) {
  const r = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
}
const send = (chat_id, text) => tg('sendMessage', { chat_id, text, parse_mode: 'HTML' });
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

async function handleUpdate(u) {
  const msg = u.message;
  if (!msg || !msg.text) return;
  const chatId = msg.chat.id;
  const text = msg.text.trim();

  if (text.startsWith('/start')) {
    const code = text.split(/\s+/)[1];
    if (!code) return send(chatId, 'Open the TaskSync app, go to Telegram, and press "Connect" to link your account.');
    const { data: user } = await db.from('users').select('id, username').eq('telegram_link_code', code).maybeSingle();
    if (!user) return send(chatId, 'This link code is invalid or already used. Generate a new one in the app.');
    await db.from('users').update({ telegram_chat_id: chatId, telegram_link_code: null }).eq('id', user.id);
    return send(chatId, `✅ Connected! Hi <b>${esc(user.username)}</b>, you will now get task reminders here.\n\nSend /today to see today's tasks.`);
  }

  if (text.startsWith('/today')) {
    const { data: user } = await db.from('users').select('id, timezone').eq('telegram_chat_id', chatId).maybeSingle();
    if (!user) return send(chatId, 'Your account is not linked yet.');
    const now = nowIn(user.timezone || DEFAULT_TZ);
    const { data: tasks } = await db.from('tasks').select('title, start_time, end_time')
      .eq('user_id', user.id).eq('day_of_week', now.dow)
      .or(`task_date.is.null,task_date.eq.${now.date}`).order('start_time');
    if (!tasks || !tasks.length) return send(chatId, `No tasks for ${DAYS[now.dow]}. 🎉`);
    const lines = tasks.map((t) => `• <b>${hhmm(t.start_time)}${t.end_time ? '–' + hhmm(t.end_time) : ''}</b>  ${esc(t.title)}`);
    return send(chatId, `📅 <b>${DAYS[now.dow]}</b>\n` + lines.join('\n'));
  }
}

let offset = 0;
async function pollTelegram() {
  try {
    const r = await tg('getUpdates', { offset, timeout: 25 });
    if (r.ok) {
      for (const u of r.result) {
        offset = u.update_id + 1;
        await handleUpdate(u).catch((e) => console.error('update error', e.message));
      }
    } else {
      console.error('Telegram:', r.description);
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  } catch (e) {
    console.error('poll error', e.message);
    await new Promise((ok) => setTimeout(ok, 5000));
  }
  setImmediate(pollTelegram);
}

async function startTelegram() {
  if (!TELEGRAM_BOT_TOKEN) return console.warn('TELEGRAM_BOT_TOKEN not set: reminders disabled');
  const me = await tg('getMe');
  if (!me.ok) return console.error('Invalid Telegram token');
  botUsername = me.result.username;
  await tg('deleteWebhook');
  console.log('Telegram bot ready: @' + botUsername);
  pollTelegram();
}

/* ---------- reminders (runs every minute) ---------- */
async function runReminders() {
  if (!TELEGRAM_BOT_TOKEN) return;
  const { data: users } = await db.from('users').select('id, timezone, telegram_chat_id').not('telegram_chat_id', 'is', null);
  for (const user of users || []) {
    const now = nowIn(user.timezone || DEFAULT_TZ);
    const { data: tasks } = await db.from('tasks').select('*').eq('user_id', user.id).eq('day_of_week', now.dow)
      .or(`task_date.is.null,task_date.eq.${now.date}`);
    for (const t of tasks || []) {
      const start = toMin(t.start_time);
      const inWindow = now.minutes >= start - t.remind_before && now.minutes <= start;
      if (!inWindow || t.last_reminded === now.date) continue;
      const { data: done } = await db.from('completions').select('task_id').eq('task_id', t.id).eq('done_date', now.date).maybeSingle();
      if (done) continue;
      const left = Math.max(start - now.minutes, 0);
      const when = left === 0 ? 'now' : `in ${left} min`;
      await send(user.telegram_chat_id,
        `⏰ <b>${esc(t.title)}</b>\nStarts ${when} (${hhmm(t.start_time)}${t.end_time ? '–' + hhmm(t.end_time) : ''})`);
      await db.from('tasks').update({ last_reminded: now.date }).eq('id', t.id);
    }
  }
}
cron.schedule('* * * * *', () => runReminders().catch((e) => console.error('reminder error', e.message)));

/* ---------- auth routes ---------- */
app.get('/health', (_, res) => res.send('ok'));

app.post('/api/register', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(username)) return res.status(400).json({ error: 'Username: 3-20 letters, numbers or _' });
  if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
  const { data: exists } = await db.from('users').select('id').eq('username', username).maybeSingle();
  if (exists) return res.status(409).json({ error: 'Username already taken' });
  const password_hash = await bcrypt.hash(password, 10);
  const { data: user, error } = await db.from('users').insert({ username, password_hash }).select().single();
  if (error) throw error;
  res.json({ token: sign(user), username });
}));

app.post('/api/login', wrap(async (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const password = String(req.body.password || '');
  const { data: user } = await db.from('users').select('*').eq('username', username).maybeSingle();
  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return res.status(401).json({ error: 'Wrong username or password' });
  }
  res.json({ token: sign(user), username });
}));

app.get('/api/me', auth, wrap(async (req, res) => {
  const { data: user } = await db.from('users').select('username, telegram_chat_id, timezone, role').eq('id', req.user.id).single();
  res.json({ username: user.username, timezone: user.timezone, role: user.role, telegramLinked: !!user.telegram_chat_id, botUsername });
}));

/* ---------- admin: see every user's tasks ---------- */
// Role is checked in the database on every request, never trusted from the token.
async function admin(req, res, next) {
  try {
    const { data: u } = await db.from('users').select('role').eq('id', req.user.id).maybeSingle();
    if (!u || u.role !== 'admin') return res.status(403).json({ error: 'Admins only' });
    next();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
}

app.get('/api/admin/tasks', auth, admin, wrap(async (req, res) => {
  const { data: users } = await db.from('users').select('id, username, timezone');
  const { data: tasks } = await db.from('tasks')
    .select('id, user_id, title, day_of_week, task_date, start_time, end_time')
    .order('start_time').range(0, 999);

  const nameOf = {};
  const todayOf = {};
  (users || []).forEach((u) => {
    nameOf[u.id] = u.username;
    todayOf[u.id] = nowIn(u.timezone || DEFAULT_TZ);
  });
  const dates = [...new Set(Object.values(todayOf).map((n) => n.date))];
  let doneSet = new Set();
  if (dates.length) {
    const { data: comps } = await db.from('completions').select('task_id, done_date').in('done_date', dates);
    doneSet = new Set((comps || []).map((c) => c.task_id + '|' + c.done_date));
  }

  const out = (tasks || []).filter((t) => nameOf[t.user_id]).map((t) => {
    const n = todayOf[t.user_id];
    const applies = t.task_date ? t.task_date === n.date : t.day_of_week === n.dow;
    return {
      id: t.id, user_id: t.user_id, username: nameOf[t.user_id], title: t.title,
      day_of_week: t.day_of_week, task_date: t.task_date,
      start_time: hhmm(t.start_time), end_time: hhmm(t.end_time),
      applies_today: applies, done_today: applies && doneSet.has(t.id + '|' + n.date),
    };
  });
  res.json({
    users: (users || []).map((u) => ({ id: u.id, username: u.username })).sort((a, b) => a.username.localeCompare(b.username)),
    tasks: out,
  });
}));

/* ---------- telegram link ---------- */
app.post('/api/telegram/link', auth, wrap(async (req, res) => {
  if (!botUsername) return res.status(503).json({ error: 'Telegram bot is not configured on the server' });
  const code = crypto.randomBytes(6).toString('hex');
  await db.from('users').update({ telegram_link_code: code }).eq('id', req.user.id);
  res.json({ link: `https://t.me/${botUsername}?start=${code}` });
}));

app.post('/api/telegram/unlink', auth, wrap(async (req, res) => {
  await db.from('users').update({ telegram_chat_id: null, telegram_link_code: null }).eq('id', req.user.id);
  res.json({ ok: true });
}));

app.post('/api/telegram/test', auth, wrap(async (req, res) => {
  const { data: user } = await db.from('users').select('telegram_chat_id').eq('id', req.user.id).single();
  if (!user.telegram_chat_id) return res.status(400).json({ error: 'Telegram not connected' });
  await send(user.telegram_chat_id, '🔔 Test reminder from TaskSync. It works!');
  res.json({ ok: true });
}));

/* ---------- tasks ---------- */
function cleanTask(b) {
  const title = String(b.title || '').trim().slice(0, 120);
  const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!title) return { error: 'Title is required' };
  if (!timeRe.test(b.start_time || '')) return { error: 'Invalid start time' };
  if (b.end_time && !timeRe.test(b.end_time)) return { error: 'Invalid end time' };

  let day = Number(b.day_of_week);
  let task_date = null;
  if (b.task_date) {
    const d = String(b.task_date);
    const dt = new Date(d + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || isNaN(dt) || dt.toISOString().slice(0, 10) !== d) return { error: 'Invalid date' };
    const y = dt.getUTCFullYear();
    if (y < 2000 || y > 2100) return { error: 'Year must be between 2000 and 2100' };
    task_date = d;
    day = (dt.getUTCDay() + 6) % 7; // 0 = Monday
  }
  if (!(day >= 0 && day <= 6)) return { error: 'Invalid day' };

  const remind = Math.min(Math.max(parseInt(b.remind_before, 10) || 0, 0), 1440);
  return { value: { title, day_of_week: day, task_date, start_time: b.start_time, end_time: b.end_time || null, remind_before: remind } };
}

app.get('/api/tasks', auth, wrap(async (req, res) => {
  const { data: user } = await db.from('users').select('timezone').eq('id', req.user.id).single();
  const now = nowIn(user.timezone || DEFAULT_TZ);
  const { data: tasks } = await db.from('tasks').select('id, title, day_of_week, task_date, start_time, end_time, remind_before')
    .eq('user_id', req.user.id).order('start_time');
  const ids = (tasks || []).map((t) => t.id);
  let doneToday = [];
  if (ids.length) {
    const { data } = await db.from('completions').select('task_id').in('task_id', ids).eq('done_date', now.date);
    doneToday = (data || []).map((d) => d.task_id);
  }
  res.json({
    today: { date: now.date, dow: now.dow },
    doneToday,
    tasks: (tasks || []).map((t) => ({ ...t, start_time: hhmm(t.start_time), end_time: hhmm(t.end_time) })),
  });
}));

app.post('/api/tasks', auth, wrap(async (req, res) => {
  const { value, error } = cleanTask(req.body);
  if (error) return res.status(400).json({ error });
  const { error: e } = await db.from('tasks').insert({ ...value, user_id: req.user.id });
  if (e) throw e;
  res.json({ ok: true });
}));

app.put('/api/tasks/:id', auth, wrap(async (req, res) => {
  const { value, error } = cleanTask(req.body);
  if (error) return res.status(400).json({ error });
  const { error: e } = await db.from('tasks').update({ ...value, last_reminded: null })
    .eq('id', req.params.id).eq('user_id', req.user.id);
  if (e) throw e;
  res.json({ ok: true });
}));

app.delete('/api/tasks/:id', auth, wrap(async (req, res) => {
  await db.from('tasks').delete().eq('id', req.params.id).eq('user_id', req.user.id);
  res.json({ ok: true });
}));

app.post('/api/tasks/:id/toggle', auth, wrap(async (req, res) => {
  const { data: task } = await db.from('tasks').select('id').eq('id', req.params.id).eq('user_id', req.user.id).maybeSingle();
  if (!task) return res.status(404).json({ error: 'Not found' });
  const { data: user } = await db.from('users').select('timezone').eq('id', req.user.id).single();
  const { date } = nowIn(user.timezone || DEFAULT_TZ);
  const { data: done } = await db.from('completions').select('task_id').eq('task_id', task.id).eq('done_date', date).maybeSingle();
  if (done) await db.from('completions').delete().eq('task_id', task.id).eq('done_date', date);
  else await db.from('completions').insert({ task_id: task.id, done_date: date });
  res.json({ done: !done });
}));

app.listen(PORT, () => {
  console.log('TaskSync running on port ' + PORT);
  startTelegram();
});
