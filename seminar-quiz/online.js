// پێشبڕکێکە لەسەر ئینتەرنێت بە Cloudflare Quick Tunnel
const { spawn } = require('child_process');
const port = process.env.PORT || 3000;
const cf = spawn('cloudflared', ['tunnel', '--url', `http://localhost:${port}`]);
let started = false, log = '';
cf.on('error', () => { console.error('cloudflared دانەمەزراوە. README.txt بخوێنەوە.'); process.exit(1); });
cf.stderr.on('data', d => {
  if (started) return;
  log += d;
  const m = log.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/);
  if (m) { started = true; process.env.PUBLIC_URL = m[0]; require('./server.js'); }
});
cf.on('exit', () => { console.error('پەیوەندی تەنەل داخرا.\n' + log.slice(-1500)); process.exit(1); });
process.on('SIGINT', () => { cf.kill(); process.exit(); });
