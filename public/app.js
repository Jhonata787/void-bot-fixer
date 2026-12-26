'use strict';
const $ = (id) => document.getElementById(id);
const token = () => localStorage.getItem('vbf-token') || '';

async function api(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: { 'x-vbf': '1', 'x-token': token(), ...opts.headers } });
  if (res.status === 401) {
    const t = prompt('Token de acesso:');
    if (t) { localStorage.setItem('vbf-token', t); return api(url, opts); }
  }
  const body = await res.json();
  if (!res.ok) throw new Error(body.error);
  return body;
}

// textContent em tudo: nomes e mensagens vêm de arquivos de terceiros.
function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function block(title, items, open) {
  const d = el('details', undefined, 'card');
  d.open = open;
  d.append(el('summary', `${title} (${items.length})`));
  const ul = el('ul');
  items.forEach((t) => ul.append(el('li', t)));
  d.append(items.length ? ul : el('p', 'Nada.'));
  return d;
}

function showReport(job) {
  const box = $('result'), r = job.report;
  box.replaceChildren();
  box.hidden = false;
  if (job.status === 'error') { box.append(el('p', `Falhou: ${job.error}`, 'card bad')); return; }
  box.append(el('p', r.verdict, `card ${r.verdict.startsWith('REPROVADO') ? 'bad' : 'good'}`));
  const a = el('a', 'BAIXAR BOT CORRIGIDO', 'btn');
  a.href = `/api/jobs/${job.id}/download?token=${encodeURIComponent(token())}`;
  box.append(a,
    block('Erros encontrados', r.found.map((p) => `${p.file}: ${p.message}`), true),
    block('Testes', r.tests.map((t) => `${t.status.toUpperCase()}: ${t.name}. ${t.detail}`), true),
    block('Arquivos corrigidos', r.changed, false),
    block('O que foi feito (segundo a IA)', r.findings.map((f) => `${f.file}: ${f.problem} → ${f.change}`), false),
    block('Bibliotecas alteradas', r.deps.map((d) => `${d.name}: ${d.before} → ${d.after}`), false),
    block('Arquivos recuperados na verificação', r.recovered, false),
    block('Não resolvido', r.unresolved.map((u) => `${u.file}: ${u.reason}`), true),
    block('Observações', r.notes, false));
}

async function follow(id) {
  $('progress').hidden = false;
  $('result').hidden = true;
  for (;;) {
    let job;
    try { job = await api(`/api/jobs/${id}`); }
    catch { $('step').textContent = 'Sem conexão, tentando de novo'; await new Promise((r) => setTimeout(r, 3000)); continue; }
    $('bar').value = job.percent;
    $('step').textContent = `${job.percent}% · ${job.step}`;
    if (job.status !== 'running') { $('progress').hidden = true; showReport(job); return history(); }
    await new Promise((r) => setTimeout(r, 1200));
  }
}

async function history() {
  const { jobs, ai } = await api('/api/jobs');
  $('ai').textContent = ai ? 'IA ativa' : 'IA desativada: configure GEMINI_API_KEY. Só o diagnóstico roda.';
  $('history').replaceChildren(...jobs.map((j) => {
    const li = el('li'), b = el('button', `${j.name} · ${new Date(j.created).toLocaleString('pt-BR')} · ${j.verdict || j.step}`);
    b.onclick = () => follow(j.id);
    li.append(b);
    return li;
  }));
}

$('file').onchange = async () => {
  const file = $('file').files[0];
  if (!file) return;
  const q = new URLSearchParams({ install: $('install').checked ? 1 : 0, execute: $('execute').checked ? 1 : 0, note: $('note').value });
  try {
    $('progress').hidden = false;
    $('step').textContent = 'Enviando';
    const { id } = await api(`/api/jobs?${q}`, { method: 'POST', body: file, headers: { 'x-filename': encodeURIComponent(file.name) } });
    await follow(id);
  } catch (e) {
    $('progress').hidden = true;
    alert(e.message);
  }
  $('file').value = '';
};

history().catch((e) => alert(e.message));
