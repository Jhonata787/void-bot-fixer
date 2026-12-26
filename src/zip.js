'use strict';
const zlib = require('node:zlib');
const fs = require('node:fs');
const path = require('node:path');

const LIMITS = { entries: 30000, file: 80 * 1024 * 1024, total: 600 * 1024 * 1024 };

const CRC = new Uint32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function safeName(raw) {
  const name = raw.replace(/\\/g, '/');
  const parts = name.split('/').filter((p) => p && p !== '.');
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name) || name.includes('\0') || parts.includes('..'))
    throw new Error(`ZIP recusado: caminho perigoso "${raw}"`);
  return parts.join('/');
}

function readZip(buf, limits = LIMITS) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 65535; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Arquivo não é um ZIP válido');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || off === 0xffffffff) throw new Error('ZIP64 não suportado');
  if (count > limits.entries) throw new Error('ZIP recusado: entradas demais');

  const files = [];
  const seen = new Set();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error('ZIP corrompido (diretório central)');
    const flags = buf.readUInt16LE(off + 8);
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const mode = buf.readUInt32LE(off + 38) >>> 16;
    const local = buf.readUInt32LE(off + 42);
    const raw = buf.toString('utf8', off + 46, off + 46 + nlen);
    off += 46 + nlen + elen + clen;

    const name = safeName(raw);
    if (!name || /[\\/]$/.test(raw)) continue;
    if ((mode & 0xf000) === 0xa000) continue; // link simbólico: ignorado
    if (flags & 1) throw new Error('ZIP protegido por senha não é suportado');
    if (seen.has(name)) throw new Error(`ZIP recusado: entrada duplicada "${name}"`);
    seen.add(name);
    total += usize;
    if (usize > limits.file || total > limits.total) throw new Error('ZIP recusado: grande demais ao extrair');

    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const comp = buf.subarray(start, start + csize);
    let data;
    if (method === 0) data = Buffer.from(comp);
    else if (method === 8) data = zlib.inflateRawSync(comp, { maxOutputLength: Math.max(usize, 1) });
    else throw new Error(`Método de compressão não suportado em "${name}"`);
    if (data.length !== usize || crc32(data) !== crc) throw new Error(`Arquivo corrompido: ${name}`);
    files.push({ name, data });
  }
  if (!files.length) throw new Error('ZIP vazio');
  return files;
}

function writeZip(files) {
  if (!files.length) throw new Error('Recusado: ZIP de saída ficaria vazio');
  if (files.length > 0xfffe) throw new Error('Arquivos demais para um ZIP sem ZIP64');
  const locals = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const comp = zlib.deflateRawSync(f.data);
    const crc = crc32(f.data);
    const l = Buffer.alloc(30);
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(0x800, 6);
    l.writeUInt16LE(8, 8); l.writeUInt16LE(0x21, 12); l.writeUInt32LE(crc, 14);
    l.writeUInt32LE(comp.length, 18); l.writeUInt32LE(f.data.length, 22); l.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x800, 8);
    c.writeUInt16LE(8, 10); c.writeUInt16LE(0x21, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(f.data.length, 24); c.writeUInt16LE(name.length, 28);
    c.writeUInt32LE(offset, 42);
    locals.push(l, name, comp);
    central.push(c, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function extractTo(files, dir) {
  for (const f of files) {
    const dest = path.join(dir, f.name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, f.data);
  }
}

function walk(dir, skip = () => false, base = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (skip(rel, e)) continue;
    if (e.isDirectory()) out.push(...walk(dir, skip, rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

module.exports = { readZip, writeZip, extractTo, walk, crc32 };
