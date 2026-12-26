'use strict';
// Ponta a ponta com IA simulada: valida o pipeline, não a qualidade do modelo.
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const zip = require('../src/zip');

const bot = {
  'bot/package.json': '{"name":"velho","version":"1.0.0","main":"index.js"}',
  'bot/index.js': "const menu = require('./plugins/menu');\nconst config = require('./config');\nmodule.exports.run = (c) => menu(c, config);\n",
  'bot/config.js': "module.exports = { apikey: 'SEGREDO-123456' };\n",
  'bot/plugins/menu.js': "module.exports = (cmd) => {\n  switch (cmd) {\n    case 'menu': return 'ok'\n    case 'ping': return 'pong'\n  \n};\n",
  'bot/plugins/jogo.js': "exports.dado = () => 4;\nexports.moeda = () => 'cara';\n",
  'bot/.env': 'TOKEN=naopodevazar\n',
};
const fixedMenu = "module.exports = (cmd) => {\n  switch (cmd) {\n    case 'menu': return 'ok'\n    case 'ping': return 'pong'\n  }\n};\n";
const prompts = [];

const mock = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  prompts.push(JSON.parse(body).contents[0].parts[0].text);
  const text = `===FILE bot/plugins/menu.js===\n${fixedMenu}===END===\n===FILE bot/plugins/jogo.js===\nexports.dado = () => 4;\n===END===\n===REPORT===\n{"findings":[{"file":"bot/plugins/menu.js","problem":"chave faltando","change":"fechei o switch"}],"unresolved":[]}\n===END===`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] })}\r\n\r\n`);
  res.end();
});

(async () => {
  assert.throws(() => zip.readZip(zip.writeZip([{ name: '../fora.js', data: Buffer.from('x') }])), /perigoso/);
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'vbf-'));
  Object.assign(process.env, { DATA_DIR: data, PORT: '0', GEMINI_API_KEY: 'teste', GEMINI_BASE_URL: `http://127.0.0.1:${mock.address().port}` });
  const server = require('../server');
  await new Promise((r) => server.on('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const input = zip.writeZip(Object.entries(bot).map(([name, s]) => ({ name, data: Buffer.from(s) })));

  const run = process.env.VBF_ONLINE === '1' ? 'install=1&execute=1' : 'install=0&execute=0';
  const { id } = await (await fetch(`${base}/api/jobs?${run}`, { method: 'POST', body: input, headers: { 'x-vbf': '1' } })).json();
  let job;
  do { await new Promise((r) => setTimeout(r, 200)); job = await (await fetch(`${base}/api/jobs/${id}`)).json(); } while (job.status === 'running');
  assert.strictEqual(job.status, 'done', job.error);

  const out = Object.fromEntries(zip.readZip(Buffer.from(await (await fetch(`${base}/api/jobs/${id}/download`)).arrayBuffer())).map((f) => [f.name, f.data.toString()]));
  assert.strictEqual(out['bot/plugins/menu.js'], fixedMenu);
  assert.strictEqual(out['bot/plugins/jogo.js'], bot['bot/plugins/jogo.js'], 'remoção de função deve ser recusada');
  assert.strictEqual(out['bot/.env'], bot['bot/.env']);
  assert.strictEqual(out['bot/config.js'], bot['bot/config.js']);
  assert.ok(!prompts.join().includes('SEGREDO-123456') && !prompts.join().includes('naopodevazar'), 'segredo vazou');
  assert.ok(!JSON.stringify(job.report).includes('SEGREDO-123456'));
  assert.ok(job.report.unresolved.some((u) => /removeria export moeda/.test(u.reason)));
  assert.ok(fs.readFileSync(path.join(data, 'jobs', id, 'original.zip')).equals(input), 'original alterado');
  console.log(JSON.stringify({ verdict: job.report.verdict, tests: job.report.tests, changed: job.report.changed }, null, 1));
  console.log('OK');
  server.close(); mock.close();
  fs.rmSync(data, { recursive: true, force: true });
})().catch((e) => { console.error(e); process.exit(1); });
