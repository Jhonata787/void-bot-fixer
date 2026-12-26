'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');
const { execFile } = require('node:child_process');
const { walk } = require('./zip');
const { SECRET_FILE } = require('./secrets');

const SKIP_DIR = /(^|\/)(node_modules|\.git|\.cache|dist\/assets)$/;
const CODE = /\.(c|m)?js$/;
const TEXT = /\.((c|m)?jsx?|tsx?|json|ya?ml|sh|py|txt|md|toml|ini|html|css)$|(^|\/)(Procfile|Dockerfile|\.env\.example)$/i;
// Indícios; a IA decide a migração e o npm confirma.
const LEGACY = {
  '@adiwajshing/baileys': 'biblioteca renomeada; hoje publicada como "baileys"',
  '@whiskeysockets/baileys': 'nome antigo; hoje publicada como "baileys"',
  request: 'descontinuada; usar fetch nativo',
  'request-promise': 'descontinuada; usar fetch nativo',
  ytdl: 'sem manutenção', 'ytdl-core': 'sem manutenção; downloads do YouTube quebram',
};

const listFiles = (dir) => walk(dir, (rel, e) => e.isDirectory() && SKIP_DIR.test(rel));

const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: 60000, maxBuffer: 4e6, ...opts }, (err, stdout, stderr) =>
    resolve({ ok: !err, code: err?.code, killed: !!err?.killed, stdout: String(stdout), stderr: String(stderr) }));
});

const cleanEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR || '/tmp' });

async function checkSyntax(dir, rel) {
  const r = await run(process.execPath, ['--check', path.join(dir, rel)], { env: cleanEnv() });
  if (r.ok) return null;
  const line = r.stderr.match(/:(\d+)\r?\n/)?.[1];
  const msg = r.stderr.match(/^\w*Error.*$/m)?.[0] || r.stderr.slice(0, 300);
  return `${msg}${line ? ` (linha ${line})` : ''}`;
}

function parseJson(text) { return JSON.parse(text.replace(/^\uFEFF/, '')); }

// A raiz é a pasta do package.json mais raso (muitos ZIPs têm uma pasta externa).
function findRoot(files) {
  const pkgs = files.filter((f) => /(^|\/)package\.json$/.test(f)).sort((a, b) => a.split('/').length - b.split('/').length);
  return pkgs.length ? path.posix.dirname(pkgs[0]).replace(/^\.$/, '') : '';
}

function existsExact(dir, rel) {
  let cur = dir;
  for (const part of rel.split('/')) {
    if (part === '..') { cur = path.dirname(cur); continue; }
    if (part === '.' || !part) continue;
    let names;
    try { names = fs.readdirSync(cur); } catch { return false; }
    if (!names.includes(part)) return false;
    cur = path.join(cur, part);
  }
  return true;
}

function resolveLocal(dir, fromRel, spec) {
  const base = path.posix.join(path.posix.dirname(fromRel), spec);
  const tries = ['', '.js', '.json', '.cjs', '.mjs', '.node', '.ts', '/index.js', '/index.json', '/package.json'];
  return tries.some((s) => {
    const p = base + s;
    return existsExact(dir, p) && fs.statSync(path.join(dir, p)).isFile();
  });
}

const IMPORT_RE = /(?:\brequire\s*\(\s*|\bimport\s*\(\s*|\bfrom\s+|^\s*import\s+)(['"])([^'"\n]+)\1/gm;
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');

async function analyze(dir) {
  const files = listFiles(dir);
  const problems = [];
  const add = (file, type, message, severity = 'erro') => problems.push({ file, type, message, severity });
  const root = findRoot(files);
  const pkgPath = root ? `${root}/package.json` : 'package.json';
  let pkg = null;
  if (!files.includes(pkgPath)) add(pkgPath, 'package.json', 'package.json não existe');
  else {
    try { pkg = parseJson(fs.readFileSync(path.join(dir, pkgPath), 'utf8')); }
    catch (e) { add(pkgPath, 'package.json', `JSON inválido: ${e.message}`); }
  }
  const declared = { ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.optionalDependencies };
  if (pkg) {
    const main = pkg.main || 'index.js';
    if (!resolveLocal(dir, pkgPath, `./${main}`)) add(pkgPath, 'package.json', `arquivo principal "${main}" não existe`);
    for (const [name, note] of Object.entries(LEGACY))
      if (declared[name]) add(pkgPath, 'dependência antiga', `${name}: ${note}`, 'aviso');
  }

  const missing = new Set();
  for (const rel of files) {
    if (SECRET_FILE.test(rel)) continue;
    const full = path.join(dir, rel);
    if (rel.endsWith('.json') && rel !== pkgPath && fs.statSync(full).size < 5e6) {
      const text = fs.readFileSync(full, 'utf8');
      if (!/(^|\/)(ts|js)config[^/]*\.json$/.test(rel)) {
        try { parseJson(text); } catch (e) { add(rel, 'JSON', e.message); }
      }
    }
    if (!CODE.test(rel)) continue;
    const src = fs.readFileSync(full, 'utf8');
    if (!src.trim()) { add(rel, 'arquivo incompleto', 'arquivo vazio', 'aviso'); continue; }
    const syntax = await checkSyntax(dir, rel);
    if (syntax) add(rel, 'sintaxe', syntax);
    for (const m of stripComments(src).matchAll(IMPORT_RE)) {
      const spec = m[2];
      if (spec.startsWith('.')) {
        if (!resolveLocal(dir, rel, spec)) add(rel, 'importação', `"${spec}" não encontrado (confira nome e maiúsculas)`);
      } else if (/^(@[\w.-]+\/)?[\w][\w.-]*(\/.*)?$/.test(spec) && !spec.startsWith('node:')) {
        const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
        if (pkg && !declared[name] && !builtinModules.includes(name) && name !== pkg.name && !missing.has(name)) {
          missing.add(name);
          add(rel, 'dependência', `"${name}" usado e não declarado no package.json`);
        }
      }
    }
    if (/useSingleFileAuthState|useSingleFileLegacyAuthState|MessageType\.|\.chatRead\(|WAConnection/.test(src))
      add(rel, 'conexão WhatsApp', 'usa API antiga do Baileys', 'aviso');
  }
  if (files.some((f) => /\.tsx?$/.test(f))) add('(projeto)', 'TypeScript', 'arquivos .ts não têm verificação de sintaxe aqui', 'aviso');
  return { root, pkg, files, problems };
}

module.exports = { analyze, checkSyntax, listFiles, run, cleanEnv, parseJson, CODE, TEXT };
