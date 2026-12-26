'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zip = require('./zip');
const { analyze, checkSyntax, run, cleanEnv, parseJson, CODE, TEXT } = require('./analyze');
const { SECRET_FILE, createVault } = require('./secrets');
const { askAI, parseReply } = require('./ai');
const { verify } = require('./verify');

const BATCH = 120000, MAX_FILE = 100000, ROUNDS = 3;
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');

// Nomes de comandos e exports: nada disso pode sumir numa correção.
function features(src) {
  const out = new Set();
  for (const m of src.matchAll(/\bcase\s+(['"`])([^'"`\n]+)\1\s*:/g)) out.add(`comando ${m[2]}`);
  for (const m of src.matchAll(/(?:^|[^\w.])(?:module\.)?exports\.(\w+)\s*=/g)) out.add(`export ${m[1]}`);
  for (const m of src.matchAll(/\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+(\w+)/g)) out.add(`export ${m[1]}`);
  for (const m of src.matchAll(/\b(?:command|cmd|pattern)\s*:\s*(['"`])([^'"`\n]+)\1/g)) out.add(`comando ${m[2]}`);
  return out;
}

// ESM e CommonJS declaram exports de formas diferentes: compara só o nome.
function lostFeatures(before, after) {
  const now = features(after);
  return [...features(before)].filter((f) => {
    if (now.has(f)) return false;
    if (!f.startsWith('export ')) return true;
    return !new RegExp(`(export\\s*\\{[^}]*\\b${f.slice(7)}\\b|module\\.exports\\s*=\\s*\\{[^}]*\\b${f.slice(7)}\\b)`).test(after);
  });
}

async function applyFiles(proposed, work, vault, rejected) {
  const changed = [];
  for (const f of proposed) {
    const rel = path.posix.normalize(f.path.replace(/\\/g, '/'));
    const reject = (reason) => rejected.push({ file: rel, reason: `correção recusada: ${reason}` });
    if (rel.startsWith('..') || rel.startsWith('/') || SECRET_FILE.test(rel) || /(^|\/)node_modules\//.test(rel) || !TEXT.test(rel)) { reject('caminho não permitido'); continue; }
    const dest = path.join(work, rel);
    const before = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
    const after = vault.restore(f.content);
    if (!after.trim()) { reject('conteúdo vazio'); continue; }
    if (/__VBF_SECRET_\d+__/.test(after)) { reject('marcador de credencial desconhecido'); continue; }
    if (before !== null) {
      const redacted = vault.redact(before).match(/__VBF_SECRET_\d+__/g) || [];
      if (redacted.some((t) => !after.includes(vault.restore(t)))) { reject('apagaria uma credencial ou configuração'); continue; }
      const lost = lostFeatures(before, after);
      if (lost.length) { reject(`removeria ${lost.slice(0, 5).join(', ')}`); continue; }
      if (CODE.test(rel) && before.length > 800 && after.length < before.length * 0.5) { reject('arquivo encolheu mais da metade'); continue; }
      if (after === before || after.trimEnd() === before.trimEnd()) continue;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const hadError = before !== null && CODE.test(rel) ? await checkSyntax(work, rel) : null;
    fs.writeFileSync(dest, after);
    const nowError = CODE.test(rel) ? await checkSyntax(work, rel) : null;
    let badJson = false;
    if (rel.endsWith('.json')) try { parseJson(after); } catch { badJson = true; }
    if ((nowError && !hadError) || badJson) {
      if (before === null) fs.rmSync(dest); else fs.writeFileSync(dest, before);
      reject(nowError || 'JSON inválido');
      continue;
    }
    changed.push(rel);
  }
  return changed;
}

async function npmVersions(pkg) {
  if (!pkg) return 'indisponível';
  const names = [...new Set([...Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }), 'baileys'])].slice(0, 60);
  const out = [];
  for (const n of names) {
    if (!/^(@[\w.-]+\/)?[\w][\w.-]*$/.test(n)) continue;
    const r = await run('npm', ['view', n, 'version', 'deprecated', 'type', 'engines.node', '--json'], { env: cleanEnv(), timeout: 20000 });
    if (r.ok) out.push(`${n}: ${r.stdout.replace(/\s+/g, ' ').trim()}`);
  }
  return out.join('\n') || 'registro npm inacessível: não altere versões sem certeza';
}

function batches(work, rels, vault) {
  const out = [];
  let cur = '';
  const skipped = [];
  for (const rel of rels) {
    const full = path.join(work, rel);
    if (!TEXT.test(rel) || SECRET_FILE.test(rel) || /(^|\/)(package-lock\.json|yarn\.lock)$/.test(rel)) continue;
    if (fs.statSync(full).size > MAX_FILE) { if (CODE.test(rel)) skipped.push(rel); continue; }
    const block = `\n===FILE ${rel}===\n${vault.redact(read(work, rel))}\n===END===\n`;
    if (cur && cur.length + block.length > BATCH) { out.push(cur); cur = ''; }
    cur += block;
  }
  if (cur) out.push(cur);
  return { out, skipped };
}

function depChanges(a, b) {
  const x = { ...a?.dependencies, ...a?.devDependencies }, y = { ...b?.dependencies, ...b?.devDependencies };
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((n) => x[n] !== y[n])
    .map((n) => ({ name: n, before: x[n] || '(não declarado)', after: y[n] || '(removido)' }));
}

async function repair(jobDir, opts, cfg, progress) {
  const src = path.join(jobDir, 'src'), work = path.join(jobDir, 'work'), testDir = path.join(jobDir, 'test');
  progress(5, 'Extraindo o ZIP');
  const original = zip.readZip(fs.readFileSync(path.join(jobDir, 'original.zip')));
  zip.extractTo(original, src);
  zip.extractTo(original, work);

  progress(15, 'Analisando arquivos');
  const first = await analyze(work);
  const vault = createVault();
  const findings = [], unresolved = [], changed = new Set();

  progress(30, 'Testando o projeto original');
  const baseline = await verify(work, testDir, first.root, opts);
  let errors = [...first.problems.filter((p) => p.severity === 'erro'), ...baseline.errors];
  const found = [...first.problems, ...baseline.errors];
  let tests = baseline.tests;

  if (!cfg.apiKey) unresolved.push({ file: '(projeto)', reason: 'IA não configurada: só diagnóstico, nenhum código foi alterado' });
  else {
    progress(40, 'Consultando versões no npm');
    const versions = await npmVersions(first.pkg);
    const tree = first.files.filter((f) => !SECRET_FILE.test(f)).slice(0, 1500).join('\n');
    for (let round = 1; round <= ROUNDS; round++) {
      // 1ª rodada revisa tudo (lógica quebrada não aparece em teste); depois, só o que falhou.
      const pkgPath = path.posix.join(first.root, 'package.json');
      let rels = zip.walk(work, (r, e) => e.isDirectory() && /(^|\/)(node_modules|\.git)$/.test(r));
      if (round > 1) {
        const bad = new Set([...errors.map((e) => e.file), pkgPath]);
        rels = rels.filter((r) => bad.has(r));
      }
      const { out, skipped } = batches(work, rels, vault);
      if (round === 1) skipped.forEach((f) => unresolved.push({ file: f, reason: 'arquivo grande demais para revisão pela IA' }));
      const rejected = [];
      let count = 0;
      for (let i = 0; i < out.length; i++) {
        progress(40 + Math.round(((round - 1 + i / out.length) / ROUNDS) * 45), `Reparando (rodada ${round}, lote ${i + 1}/${out.length})`);
        const prompt = `PROBLEMAS RELATADOS PELO DONO:\n${opts.note || '(nenhum)'}\n\nERROS DETECTADOS:\n${vault.redact(JSON.stringify([...errors, ...first.problems.filter((p) => p.severity === 'aviso')].slice(0, 200)))}\n\nCORREÇÕES RECUSADAS ANTES:\n${JSON.stringify(unresolved.slice(-20))}\n\nVERSÕES DO NPM:\n${versions}\n\nÁRVORE:\n${tree}\n\nARQUIVOS:\n${out[i]}`;
        const reply = await askAI(prompt, cfg);
        const parsed = parseReply(reply.text);
        if (reply.truncated) rejected.push({ file: `(lote ${i + 1})`, reason: 'resposta da IA cortada; arquivos incompletos descartados' });
        const done = await applyFiles(parsed.files, work, vault, rejected);
        done.forEach((f) => changed.add(f));
        count += done.length;
        findings.push(...parsed.report.findings);
        unresolved.push(...parsed.report.unresolved);
      }
      unresolved.push(...rejected);
      progress(40 + Math.round((round / ROUNDS) * 45), `Testando (rodada ${round})`);
      const after = await analyze(work);
      const check = await verify(work, testDir, after.root, opts);
      tests = check.tests;
      errors = [...after.problems.filter((p) => p.severity === 'erro'), ...check.errors];
      if (!errors.length || !count) break;
    }
  }

  progress(90, 'Conferindo o resultado final');
  const final = await analyze(work);
  errors = [...final.problems.filter((p) => p.severity === 'erro'), ...errors.filter((e) => ['carregamento', 'instalação'].includes(e.type))];
  tests = [{ name: 'Sintaxe, JSON e importações', status: final.problems.some((p) => p.severity === 'erro') ? 'falhou' : 'passou', detail: 'verificação estática' }, ...tests];

  progress(95, 'Gerando o novo ZIP');
  const deps = depChanges(first.pkg, final.pkg);
  const out = new Map(original.map((f) => [f.name, f.data]));
  for (const rel of changed) out.set(rel, fs.readFileSync(path.join(work, rel)));
  const notes = [];
  if (deps.length) {
    const stale = [...out.keys()].filter((n) => /(^|\/)(node_modules\/|package-lock\.json$|yarn\.lock$)/.test(n));
    stale.forEach((n) => out.delete(n));
    if (stale.length) notes.push('node_modules/lockfile antigos removidos do ZIP novo porque as dependências mudaram. Rode npm install.');
  }
  const data = zip.writeZip([...out].map(([name, d]) => ({ name, data: d })));
  zip.readZip(data);
  fs.writeFileSync(path.join(jobDir, 'fixed.zip'), data);

  const still = new Set(errors.map((e) => e.file));
  const recovered = [...new Set(found.filter((p) => p.severity !== 'aviso' && changed.has(p.file) && !still.has(p.file)).map((p) => p.file))];
  for (const e of errors) unresolved.push({ file: e.file, reason: e.message });
  fs.rmSync(src, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });

  const failed = tests.some((t) => t.status === 'falhou');
  const report = {
    found, findings, unresolved, tests, deps, notes,
    changed: [...changed],
    recovered,
    verdict: failed ? 'REPROVADO nos testes executados' : 'Passou nos testes executados (WhatsApp não testado)',
  };
  return JSON.parse(vault.redact(JSON.stringify(report)));
}

module.exports = { repair, features, lostFeatures };
