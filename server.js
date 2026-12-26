'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { repair } = require('./src/repair');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const TOKEN = process.env.ACCESS_TOKEN || '';
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const MAX_UPLOAD = 200 * 1024 * 1024;
const LOCAL = ['127.0.0.1', 'localhost', '::1'].includes(HOST);
const cfg = {
  apiKey: process.env.GEMINI_API_KEY || '',
  baseUrl: process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com',
  model: process.env.AI_MODEL || 'gemini-3.8-flash',
  maxTokens: Number(process.env.AI_MAX_TOKENS || 65536),
};
if (!LOCAL && TOKEN.length < 12) { console.error('Para expor na rede, defina ACCESS_TOKEN com 12+ caracteres.'); process.exit(1); }

const jobsDir = path.join(DATA, 'jobs');
fs.mkdirSync(jobsDir, { recursive: true });
const save = (job) => fs.writeFileSync(path.join(jobsDir, job.id, 'job.json'), JSON.stringify(job));
const load = (id) => { try { return JSON.parse(fs.readFileSync(path.join(jobsDir, id, 'job.json'), 'utf8')); } catch { return null; } };
for (const id of fs.readdirSync(jobsDir)) {
  const j = load(id);
  if (j?.status === 'running') save({ ...j, status: 'error', error: 'Servidor reiniciado durante o reparo' });
}

let queue = Promise.resolve();
function enqueue(job, opts) {
  queue = queue.then(async () => {
    try {
      job.report = await repair(path.join(jobsDir, job.id), opts, cfg, (percent, step) => { Object.assign(job, { percent, step }); save(job); });
      Object.assign(job, { status: 'done', percent: 100, step: 'Concluído' });
    } catch (e) {
      Object.assign(job, { status: 'error', error: e.message });
    }
    save(job);
  });
}

const send = (res, code, body, type = 'application/json', extra = {}) => {
  res.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'", ...extra });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};
const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'], '/manifest.json': ['manifest.json', 'application/manifest+json'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    // Bloqueia DNS rebinding quando o servidor é só local.
    if (LOCAL && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(req.headers.host || '')) return send(res, 403, { error: 'host recusado' });
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, fs.readFileSync(path.join(__dirname, 'public', file)), type);
    }
    if (TOKEN && !same(Buffer.from(String(req.headers['x-token'] || url.searchParams.get('token') || '')).toString('hex'), Buffer.from(TOKEN).toString('hex')))
      return send(res, 401, { error: 'token inválido' });

    if (req.method === 'GET' && url.pathname === '/api/jobs') {
      const jobs = fs.readdirSync(jobsDir).map(load).filter(Boolean).sort((a, b) => b.created - a.created)
        .map(({ report, ...j }) => ({ ...j, verdict: report?.verdict }));
      return send(res, 200, { jobs, ai: !!cfg.apiKey });
    }
    if (req.method === 'POST' && url.pathname === '/api/jobs') {
      if (req.headers['x-vbf'] !== '1') return send(res, 403, { error: 'requisição recusada' });
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > MAX_UPLOAD) return send(res, 413, { error: 'ZIP maior que 200 MB' });
        chunks.push(c);
      }
      const body = Buffer.concat(chunks);
      if (body.length < 22 || body.readUInt16LE(0) !== 0x4b50) return send(res, 400, { error: 'Envie um arquivo .zip' });
      let name = 'bot.zip';
      try { name = decodeURIComponent(req.headers['x-filename'] || name).replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0, 80); } catch {}
      const job = { id: crypto.randomUUID(), name, created: Date.now(), status: 'running', percent: 0, step: 'Na fila' };
      fs.mkdirSync(path.join(jobsDir, job.id));
      fs.writeFileSync(path.join(jobsDir, job.id, 'original.zip'), body, { mode: 0o400 });
      save(job);
      enqueue(job, { install: url.searchParams.get('install') === '1', execute: url.searchParams.get('execute') === '1',
        note: (url.searchParams.get('note') || '').slice(0, 2000) });
      return send(res, 201, { id: job.id });
    }
    const m = url.pathname.match(/^\/api\/jobs\/([0-9a-f-]{36})(\/download)?$/);
    const job = m && load(m[1]);
    if (req.method === 'GET' && job) {
      if (!m[2]) return send(res, 200, job);
      if (job.status !== 'done') return send(res, 409, { error: 'reparo não concluído' });
      return send(res, 200, fs.readFileSync(path.join(jobsDir, job.id, 'fixed.zip')), 'application/zip',
        { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent('corrigido-' + job.name)}` });
    }
    send(res, 404, { error: 'não encontrado' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'erro interno' });
  }
});
server.listen(PORT, HOST, () => console.log(`VOID BOT FIXER AI em http://${HOST}:${PORT} | IA: ${cfg.apiKey ? cfg.model : 'desativada (sem GEMINI_API_KEY)'}`));
module.exports = server;
