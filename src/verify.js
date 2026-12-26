'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { run, cleanEnv, parseJson, listFiles, CODE } = require('./analyze');
const { SECRET_FILE } = require('./secrets');

let permFlag;
async function permissionFlag() {
  if (permFlag !== undefined) return permFlag;
  for (const f of ['--permission', '--experimental-permission'])
    if ((await run(process.execPath, [f, '-e', '0'])).ok) return (permFlag = f);
  return (permFlag = null);
}

// Cópia descartável, sem credenciais, para instalar e carregar o projeto.
function makeTestCopy(work, testDir) {
  fs.rmSync(testDir, { recursive: true, force: true });
  for (const rel of listFiles(work)) {
    if (SECRET_FILE.test(rel)) continue;
    const dest = path.join(testDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(work, rel), dest);
  }
  fs.mkdirSync(testDir, { recursive: true });
}

const HARNESS = `import { pathToFileURL } from 'node:url';
try { await import(pathToFileURL(process.argv[2]).href); console.log('__VBF_LOADED__'); process.exit(0); }
catch (e) { console.log('__VBF_FAIL__' + String(e?.code || '') + ' ' + String(e?.message || e).split('\\n')[0]); process.exit(1); }
`;

async function verify(work, testDir, root, { install, execute }) {
  const tests = [];
  const errors = [];
  const add = (name, status, detail = '') => tests.push({ name, status, detail });
  makeTestCopy(work, testDir);
  const cwd = path.join(testDir, root);

  let installed = false;
  if (!install) add('Instalação das dependências', 'não testado', 'desativada');
  else if (!fs.existsSync(path.join(cwd, 'package.json'))) add('Instalação das dependências', 'não testado', 'sem package.json');
  else {
    const r = await run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd, env: cleanEnv(), timeout: 6 * 60000 });
    installed = r.ok;
    const detail = r.ok ? 'scripts de instalação ignorados' : (r.killed ? 'tempo esgotado' : r.stderr.slice(-600));
    add('Instalação das dependências', r.ok ? 'passou' : 'falhou', detail);
    if (!r.ok) errors.push({ file: path.posix.join(root, 'package.json'), type: 'instalação', message: detail });
  }

  const flag = execute && installed ? await permissionFlag() : null;
  if (!execute) add('Carregamento dos módulos', 'não testado', 'execução do código não autorizada');
  else if (!installed) add('Carregamento dos módulos', 'não testado', 'dependências não instaladas');
  else if (!flag) add('Carregamento dos módulos', 'não testado', 'este Node não tem modelo de permissões');
  else {
    const harness = path.join(testDir, '__vbf_load.mjs');
    fs.writeFileSync(harness, HARNESS);
    const real = fs.realpathSync(testDir);
    const modules = listFiles(testDir).filter((f) => CODE.test(f) && !f.startsWith('__vbf') && !/(^|\/)(test|tests)\//.test(f)).slice(0, 400);
    let ok = 0, unknown = 0, failed = 0;
    for (const rel of modules) {
      const r = await run(process.execPath,
        [flag, `--allow-fs-read=${real}`, `--allow-fs-read=${real}/*`, `--allow-fs-write=${real}/*`, path.join(real, '__vbf_load.mjs'), path.join(real, rel)],
        { cwd: path.join(real, root), env: cleanEnv(), timeout: 8000 });
      const fail = r.stdout.match(/__VBF_FAIL__(.*)/)?.[1];
      if (r.stdout.includes('__VBF_LOADED__')) ok++;
      else if (r.killed || /ERR_ACCESS_DENIED|ERR_DLOPEN_DISABLED|native addon/i.test(fail + r.stderr)) unknown++;
      else {
        failed++;
        errors.push({ file: rel, type: 'carregamento', message: (fail || r.stderr.split('\n').find((l) => /Error/.test(l)) || `encerrou com código ${r.code}`).trim().slice(0, 400) });
      }
    }
    add('Carregamento dos módulos', failed ? 'falhou' : ok ? 'passou' : 'não testado',
      `${ok} carregaram, ${failed} falharam, ${unknown} inconclusivos (tempo ou bloqueio de segurança)`);
  }
  add('Conexão com o WhatsApp e respostas dos comandos', 'não testado', 'exige parear um número real');
  fs.rmSync(testDir, { recursive: true, force: true });
  return { tests, errors };
}

module.exports = { verify, parseJson };
