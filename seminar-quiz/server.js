const http = require('http'), fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const PORT = process.env.PORT || 3000;
const PIN = process.env.PIN || String(crypto.randomInt(100000, 1000000));
const DB = path.join(__dirname, 'data.json');

let S = { questions: [], players: {}, index: -1, phase: 'lobby', startedAt: 0, duration: 10 };
const ips = () => Object.values(os.networkInterfaces()).flat().filter(i => i.family === 'IPv4' && !i.internal).map(i => i.address)
  .sort((a, b) => b.startsWith('192.168.') - a.startsWith('192.168.'));
const links = () => {
  const url = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL;
  return url ? [url] : ips().map(i => `http://${i}:${PORT}`);
};

// داتا: ئەگەر DATABASE_URL هەبێت لە PostgreSQL، ئەگەرنا لە data.json
let pool = null, dirty = false, writing = null;
async function load() {
  if (!process.env.DATABASE_URL) {
    try { S = { ...S, ...JSON.parse(fs.readFileSync(DB, 'utf8')) }; } catch {}
    return;
  }
  const { Pool } = require('pg');
  pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  pool.on('error', e => console.error('database:', e.message));
  await pool.query('CREATE TABLE IF NOT EXISTS quiz_state (id int PRIMARY KEY, data jsonb NOT NULL)');
  const { rows } = await pool.query('SELECT data FROM quiz_state WHERE id = 1');
  if (rows[0]) S = { ...S, ...rows[0].data };
}
async function flush() {
  while (dirty) {
    dirty = false;
    try {
      await pool.query('INSERT INTO quiz_state (id, data) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET data = $1', [JSON.stringify(S)]);
    } catch (e) { dirty = true; console.error('database:', e.message); await new Promise(r => setTimeout(r, 2000)); }
  }
  writing = null;
}
function save() {
  if (!pool) return fs.writeFileSync(DB, JSON.stringify(S));
  dirty = true;
  if (!writing) writing = flush();
}
let timer = null;
const PAUSE = 2000; // پشووی نێوان پرسیارەکان
let fails = 0, lockedUntil = 0;
// پاراستنی PIN لە تاقیکردنەوەی یەک لە دوای یەک
function isHost(pin) {
  if (Date.now() < lockedUntil) return false;
  if (pin === PIN) { fails = 0; return true; }
  if (++fails >= 10) { fails = 0; lockedUntil = Date.now() + 60000; }
  return false;
}

function ranking() {
  return Object.values(S.players).map(p => {
    // کۆی کاتی هەموو پرسیارەکان؛ پرسیاری بێ وەڵام بە تەواوی کاتەکە دەژمێردرێت
    let ms = 0;
    for (let i = 0; i <= S.index; i++) ms += p.answers[i] ? p.answers[i].ms : S.duration * 1000;
    return { name: p.name, correct: Object.values(p.answers).filter(x => x.correct).length, time: +(ms / 1000).toFixed(2) };
  }).sort((a, b) => b.correct - a.correct || a.time - b.time);
}

// هەر کەسێک تەنها ئەو زانیاریانە دەبینێت کە ڕێگەی پێدراوە
function view(c) {
  const q = S.questions[S.index];
  const v = { phase: S.phase, index: S.index, total: S.questions.length, duration: S.duration,
    left: S.phase === 'question' ? Math.max(0, S.startedAt + S.duration * 1000 - Date.now()) : 0,
    count: Object.keys(S.players).length };
  if (q && (S.phase === 'question' || S.phase === 'reveal')) {
    v.q = { text: q.text, options: q.options };
    v.answered = Object.values(S.players).filter(p => p.answers[S.index]).length;
  }
  if (c.host) return { ...v, questions: S.questions, duration: S.duration, links: links(), ranking: ranking() };
  const p = S.players[c.token];
  if (p) {
    v.name = p.name;
    const a = p.answers[S.index];
    if (a) v.mine = { choice: a.choice };
  }
  return v;
}

function reveal() {
  clearTimeout(timer);
  if (S.phase !== 'question') return;
  S.phase = 'reveal'; save();
  timer = setTimeout(next, PAUSE);
}
function next() {
  clearTimeout(timer);
  if (S.index + 1 >= S.questions.length) S.phase = 'end';
  else {
    S.index++; S.phase = 'question'; S.startedAt = Date.now();
    timer = setTimeout(reveal, S.duration * 1000);
  }
  save();
}
const actions = {
  join(b) {
    const name = String(b.name || '').trim().slice(0, 30);
    if (!name) return { error: 'ناوەکەت بنووسە' };
    if (Object.keys(S.players).length >= 500) return { error: 'شوێن پڕە' };
    if (Object.values(S.players).some(p => p.name.toLowerCase() === name.toLowerCase())) return { error: 'ئەم ناوە گیراوە' };
    const token = crypto.randomUUID();
    S.players[token] = { name, answers: {} };
    return { token };
  },
  answer(b) {
    const p = S.players[b.token], q = S.questions[S.index];
    const ms = Date.now() - S.startedAt;
    if (!p || S.phase !== 'question' || b.index !== S.index || ms > S.duration * 1000) return { error: 'کاتی وەڵام نەماوە' };
    if (p.answers[S.index] || !Number.isInteger(b.choice) || !q.options[b.choice]) return { error: 'وەڵام وەرنەگیرا' };
    const correct = b.choice === q.answer;
    p.answers[S.index] = { choice: b.choice, ms, correct, points: correct ? Math.round(1000 - 500 * ms / (S.duration * 1000)) : 0 };
    if (Object.values(S.players).every(x => x.answers[S.index])) setImmediate(reveal);
    return {};
  },
  questions(b) {
    if (S.phase !== 'lobby') return { error: 'سەرەتا پێشبڕکێکە ڕیسێت بکە' };
    S.questions = (Array.isArray(b.questions) ? b.questions : []).filter(q =>
      q && q.text && Array.isArray(q.options) && q.options.length >= 2 && q.options.every(Boolean) && q.options[q.answer]);
    S.duration = Math.min(120, Math.max(5, Number(b.duration) || 10));
    return {};
  },
  next() { if (!S.questions.length) return { error: 'هیچ پرسیارێک نییە' }; if (S.phase !== 'question' && S.phase !== 'end') next(); return {}; },
  reveal() { reveal(); return {}; },
  reset(b) {
    clearTimeout(timer); S.index = -1; S.phase = 'lobby';
    if (b.players) S.players = {}; else Object.values(S.players).forEach(p => p.answers = {});
    return {};
  }
};
const HOST_ONLY = ['questions', 'next', 'reveal', 'reset'];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' }); res.end(body); };
  if (url.pathname === '/state') {
    const pin = url.searchParams.get('pin');
    const host = pin !== null && isHost(pin);
    if (pin !== null && !host) return send(403, '{}');
    return send(200, JSON.stringify(view({ host, token: url.searchParams.get('token') })));
  }
  if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
    const name = url.pathname.slice(5);
    let raw = '';
    req.on('data', d => { raw += d; if (raw.length > 2e5) req.destroy(); });
    return req.on('end', () => {
      let b; try { b = JSON.parse(raw || '{}') || {}; } catch { return send(400, '{}'); }
      if (!Object.hasOwn(actions, name)) return send(404, '{}');
      if (HOST_ONLY.includes(name) && !isHost(b.pin)) return send(403, JSON.stringify({ error: 'PIN هەڵەیە' }));
      const out = actions[name](b);
      if (!out.error) { save(); }
      send(out.error ? 400 : 200, JSON.stringify(out));
    });
  }
  const file = { '/': 'index.html', '/host': 'host.html', '/style.css': 'style.css', '/qrcode.js': 'qrcode.js' }[url.pathname];
  if (!file) return send(404, 'not found', 'text/plain');
  send(200, fs.readFileSync(path.join(__dirname, 'public', file)), file.endsWith('css') ? 'text/css' : file.endsWith('js') ? 'text/javascript' : 'text/html');
});
const listen = () => server.listen(PORT, () => {
  console.log(`\nبەشداربووان:  ${links().join('  یان  ')}`);
  console.log(`بەڕێوەبەر:    http://localhost:${PORT}/host\nPIN:          ${PIN}\n`);
});

load().then(() => {
  if (S.phase === 'question') timer = setTimeout(reveal, Math.max(0, S.startedAt + S.duration * 1000 - Date.now()));
  if (S.phase === 'reveal') timer = setTimeout(next, PAUSE);
  listen();
}).catch(e => { console.error('پەیوەندی داتابەیس سەرکەوتوو نەبوو:', e.message); process.exit(1); });
process.on('SIGTERM', async () => { await writing; process.exit(0); });
