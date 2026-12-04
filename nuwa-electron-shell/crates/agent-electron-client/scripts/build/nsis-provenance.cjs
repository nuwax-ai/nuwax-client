'use strict';

// NSIS 3.0.4.1 x86 Unicode, non-solid Deflate (electron-builder 25.1.8).
// Format: https://github.com/kichik/nsis/blob/v304/Source/exehead/fileform.h
// Compare the actual VM program and native stub, not just extracted files.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { inflateRawSync } = require('node:zlib');
const HEADER_SIZE = 300, SECTION_SIZE = 16408, ENTRY_SIZE = 28, EW_EXTRACTFILE = 20;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function payloadIdentity(record) {
  return record.pe ? `pe:${record.pe.normalizedSha256}` : record.script ? `script:${record.script.sha256}` : `bytes:${record.sha256}`;
}
function nsisIdentity(file, { payloads, special = [], applicationSize, details }) {
  const fd = fs.openSync(file, 'r'), size = fs.fstatSync(fd).size;
  const read = (offset, length) => {
    assert(Number.isSafeInteger(offset) && offset >= 0 && length >= 0 && offset + length <= size, 'Truncated NSIS data');
    const bytes = Buffer.alloc(length); assert.equal(fs.readSync(fd, bytes, 0, length, offset), length); return bytes;
  };
  try {
    const dos = read(0, 64); assert.equal(dos.toString('ascii', 0, 2), 'MZ');
    const pe = dos.readUInt32LE(60), coff = read(pe, 24);
    assert.equal(coff.toString('binary', 0, 4), 'PE\0\0'); assert.equal(coff.readUInt16LE(4), 0x14c, 'Expected x86 NSIS');
    const opt = pe + 24, optionalSize = coff.readUInt16LE(20), optional = read(opt, optionalSize);
    assert.equal(optional.readUInt16LE(0), 0x10b, 'Expected PE32 NSIS');
    let overlay = 0;
    const sections = read(opt + optionalSize, coff.readUInt16LE(6) * 40);
    for (let at = 0; at < sections.length; at += 40) overlay = Math.max(overlay, sections.readUInt32LE(at + 20) + sections.readUInt32LE(at + 16));
    assert(overlay >= opt + optionalSize && overlay < 4 * 1024 * 1024, 'Unexpected NSIS stub size');
    const stub = read(0, overlay), first = read(overlay, 32);
    assert.equal(first.subarray(4, 20).toString('hex'), 'efbeadde4e756c6c736f6674496e7374', 'Missing NSIS first header');
    const flags = first.readUInt32LE(0), headerSize = first.readUInt32LE(20), compressed = first.readUInt32LE(28);
    assert((flags & ~15) === 0 && headerSize >= HEADER_SIZE && headerSize <= 16 * 1024 * 1024, 'Unsupported NSIS header');
    const packedSize = compressed & 0x7fffffff;
    assert(packedSize <= 16 * 1024 * 1024, 'Unsupported solid NSIS stream');
    const packed = read(overlay + 32, packedSize);
    const header = compressed & 0x80000000 ? inflateRawSync(packed, { maxOutputLength: headerSize }) : packed;
    assert.equal(header.length, headerSize, 'Unsupported NSIS compression');
    const block = index => [header.readUInt32LE(4 + index * 8), header.readUInt32LE(8 + index * 8)];
    const [sectionOffset, sectionCount] = block(1), [entries, count] = block(2), [strings] = block(3), [languages] = block(4);
    assert.equal(block(0)[0], HEADER_SIZE, 'Unsupported NSIS header layout');
    assert.equal(sectionOffset + sectionCount * SECTION_SIZE, entries, 'Unsupported Unicode NSIS sections');
    assert.equal(entries + count * ENTRY_SIZE, strings, 'Unsupported NSIS instruction layout');
    assert(strings <= languages && languages <= header.length && strings % 2 === 0, 'Invalid NSIS strings');
    // Display-only section sizes change when signatures enlarge embedded files.
    for (let i = 0; i < sectionCount; i++) header.fill(0, sectionOffset + i * SECTION_SIZE + 20, sectionOffset + i * SECTION_SIZE + 24);
    // Builder 25 uses ceil(bytes/1024) for UNPACKED_SIZE and round(bytes/1024)
    // for ESTIMATED_SIZE. Both are bound to the verified application byte count;
    // no other numeric/string changes are allowed in the program.
    if (applicationSize !== undefined) {
      assert(Number.isSafeInteger(applicationSize) && applicationSize > 0, 'Invalid verified application byte count');
      for (const estimate of new Set([Math.ceil(applicationSize / 1024), Math.round(applicationSize / 1024)])) {
        const value = Buffer.from(String(estimate) + '\0', 'utf16le');
        const positions = [];
        for (let at = strings; at + value.length <= languages; at += 2) {
          if ((at === strings || header.readUInt16LE(at - 2) === 0) && header.subarray(at, at + value.length).equals(value)) positions.push(at);
        }
        assert.equal(positions.length, 1, 'Missing or ambiguous NSIS application size constant');
        header.fill(0x30, positions[0], positions[0] + value.length - 2);
      }
    }
    const allowed = new Map(Object.values(payloads).map(record => [record.sha256, payloadIdentity(record)]));
    for (const [sha256, identity] of special) allowed.set(sha256, identity);
    const dataStart = overlay + 32 + packedSize, references = [], chunks = new Map();
    for (let i = 0; i < count; i++) {
      const at = entries + i * ENTRY_SIZE, opcode = header.readUInt32LE(at);
      if (opcode !== EW_EXTRACTFILE) continue; // preserve every other operand
      const offset = header.readUInt32LE(at + 12);
      if (!chunks.has(offset)) {
        const length = read(dataStart + offset, 4).readUInt32LE(0), compressedFile = Boolean(length & 0x80000000), bytes = length & 0x7fffffff;
        let sha256;
        if (compressedFile) {
          assert(bytes <= 64 * 1024 * 1024, 'Unexpected compressed NSIS payload');
          sha256 = digest(inflateRawSync(read(dataStart + offset + 4, bytes), { maxOutputLength: 64 * 1024 * 1024 }));
        } else {
          const h = createHash('sha256');
          for (let pos = 0; pos < bytes; pos += 1024 * 1024) h.update(read(dataStart + offset + 4 + pos, Math.min(1024 * 1024, bytes - pos)));
          sha256 = h.digest('hex');
        }
        assert(allowed.has(sha256), 'NSIS instruction references unverified payload bytes');
        chunks.set(offset, allowed.get(sha256));
      }
      references.push([i, chunks.get(offset)]);
      header.fill(0, at + 12, at + 16); // bind relocated data to its verified body above
      if ((header.readUInt32LE(at + 4) & 7) < 3) header.fill(0, at + 16, at + 24);
    }
    // Authenticode changes only these native header fields. All native code,
    // resources, VM opcodes, branches, strings and extraction destinations stay.
    stub.fill(0, opt + 64, opt + 68); stub.fill(0, opt + 128, opt + 136);
    if (details) Object.assign(details, { stub: Buffer.from(stub), header: Buffer.from(header), entries, count, strings, languages, langCount: block(4)[1], languageEnd: block(5)[0] });
    return { flags, stubSha256: digest(stub), programSha256: digest(header), references };
  } finally { fs.closeSync(fd); }
}

// NSIS can enumerate its language tables in a different order on another
// Windows host. Compare their resolved strings and dialog resources, while
// continuing to compare all instructions, direct strings and native code.
function semanticLanguages(data) {
  const { header, strings, languages, languageEnd, langCount } = data;
  assert(langCount > 0 && languageEnd >= languages && (languageEnd - languages) % langCount === 0, 'Unsupported language tables');
  const size = (languageEnd - languages) / langCount;
  assert(size >= 10 && (size - 10) % 4 === 0 && languageEnd <= header.length, 'Invalid language table size');
  const table = new Map(), spans = [], stringAt = index => {
    if (index === 0) return '';
    assert(index > 0 && strings + index * 2 < languages, 'Invalid localized string index');
    const start = strings + index * 2; let end = start;
    while (end + 1 < languages && header.readUInt16LE(end) !== 0) end += 2;
    assert(end + 1 < languages, 'Unterminated localized string');
    spans.push([start, end + 2]); return header.subarray(start, end).toString('hex');
  };
  for (let i = 0; i < langCount; i++) {
    const pos = languages + i * size, lang = header.readUInt16LE(pos), dialog = header.readInt32LE(pos + 2), rtl = header.readInt32LE(pos + 6), values = [];
    assert(!table.has(lang) && dialog >= 0 && dialog % 100 === 0 && (rtl === 0 || rtl === 1), 'Invalid language metadata');
    for (let at = pos + 10; at < pos + size; at += 4) values.push(stringAt(header.readInt32LE(at)));
    table.set(lang, { dialog, rtl, values });
  }
  const masked = Buffer.from(header);
  for (const [start, end] of spans) masked.fill(0, start, end);
  masked.fill(0, languages, languageEnd);
  return { table, masked };
}
function directString(header, start, end, index) {
  let at = start + index * 2;
  if (at < start || at + 1 >= end) return null;
  const begin = at;
  while (at + 1 < end && header.readUInt16LE(at) !== 0) at += 2;
  return at + 1 < end ? header.subarray(begin, at).toString('hex') : null;
}
function resources(stub) {
  const pe = stub.readUInt32LE(60), opt = pe + 24, count = stub.readUInt16LE(pe + 6), optional = stub.readUInt16LE(pe + 20), sections = [];
  assert(stub.readUInt16LE(opt) === 0x10b, 'Unsupported resource PE');
  for (let i = 0; i < count; i++) {
    const at = opt + optional + i * 40;
    assert(at + 40 <= stub.length, 'Truncated section');
    sections.push({ name: stub.subarray(at, at + 8).toString('ascii').replace(/\0.*$/, ''), virtualSize: stub.readUInt32LE(at + 8), va: stub.readUInt32LE(at + 12), size: stub.readUInt32LE(at + 16), raw: stub.readUInt32LE(at + 20), flags: stub.readUInt32LE(at + 36) });
  }
  const section = sections.find(s => s.name === '.rsrc');
  assert(section && !(section.flags & 0x20000000) && section.raw + section.size <= stub.length, 'Unsupported resource section');
  const resolve = rva => { const s = sections.find(x => rva >= x.va && rva < x.va + Math.max(x.virtualSize, x.size)); assert(s, 'Resource RVA outside sections'); const result = s.raw + rva - s.va; assert(result < stub.length, 'Resource RVA outside stub'); return result; };
  const base = resolve(stub.readUInt32LE(opt + 96 + 16)), values = new Map(), visited = new Set();
  const walk = (offset, keys) => {
    assert(keys.length <= 3 && !visited.has(offset), 'Invalid resource directory'); visited.add(offset);
    const at = base + offset; assert(at >= section.raw && at + 16 <= section.raw + section.size, 'Resource directory out of bounds');
    const count = stub.readUInt16LE(at + 12) + stub.readUInt16LE(at + 14);
    assert(at + 16 + count * 8 <= section.raw + section.size, 'Resource entries out of bounds');
    for (let i = 0; i < count; i++) {
      let key = stub.readUInt32LE(at + 16 + i * 8); const pointer = stub.readUInt32LE(at + 20 + i * 8);
      if (key & 0x80000000) { const pos = base + (key & 0x7fffffff); assert(pos + 2 <= stub.length, 'Invalid resource name'); const length = stub.readUInt16LE(pos); assert(pos + 2 + length * 2 <= stub.length, 'Invalid resource name'); key = stub.subarray(pos + 2, pos + 2 + length * 2).toString('utf16le'); }
      if (pointer & 0x80000000) walk(pointer & 0x7fffffff, [...keys, key]);
      else {
        assert(keys.length === 2 && base + pointer + 16 <= stub.length, 'Invalid resource leaf');
        const pos = base + pointer, start = resolve(stub.readUInt32LE(pos)), length = stub.readUInt32LE(pos + 4), codepage = stub.readUInt32LE(pos + 8);
        assert(start + length <= stub.length, 'Resource data outside stub');
        const id = JSON.stringify([...keys, key]); assert(!values.has(id), 'Duplicate resource');
        values.set(id, { keys: [...keys, key], value: `${codepage}:${digest(stub.subarray(start, start + length))}` });
      }
    }
  };
  walk(0, []);
  const rest = Buffer.from(stub); rest.fill(0, section.raw, section.raw + section.size);
  return { values, rest };
}
function assertNsisSemantics(before, after) {
  assert(before.stub.length === after.stub.length && before.header.length === after.header.length && before.entries === after.entries && before.count === after.count && before.strings === after.strings && before.languages === after.languages && before.languageEnd === after.languageEnd, 'NSIS structure differs');
  const a = semanticLanguages(before), b = semanticLanguages(after), dialogMap = new Map();
  assert.deepEqual(a.masked, b.masked, 'NSIS non-language code or strings differ');
  assert.deepEqual([...a.table.keys()].sort((x,y) => x-y), [...b.table.keys()].sort((x,y) => x-y), 'NSIS language set differs');
  for (const [lang, x] of a.table) {
    const y = b.table.get(lang); assert.equal(x.rtl, y.rtl, 'NSIS language direction differs'); assert.deepEqual(x.values, y.values, 'NSIS language strings differ');
    if (dialogMap.has(x.dialog)) assert.equal(dialogMap.get(x.dialog), y.dialog, 'Inconsistent dialog mapping'); else dialogMap.set(x.dialog, y.dialog);
  }
  assert.equal(new Set(dialogMap.values()).size, dialogMap.size, 'Ambiguous dialog mapping');
  // Integer operands may directly reference a string-table index. Even when
  // they are numeric constants, comparing the possible strings is fail-closed.
  const check = value => { if (value > 0 && value < (before.languages - before.strings) / 2) assert.equal(directString(before.header, before.strings, before.languages, value), directString(after.header, after.strings, after.languages, value), 'NSIS direct string differs'); };
  for (let pos = 68; pos + 4 <= before.entries; pos += 4) check(before.header.readInt32LE(pos));
  for (let i = 0; i < before.count; i++) for (let j = 1; j < 7; j++) check(before.header.readInt32LE(before.entries + i * ENTRY_SIZE + j * 4));
  const ra = resources(before.stub), rb = resources(after.stub);
  assert.deepEqual(ra.rest, rb.rest, 'NSIS native stub differs');
  assert.equal(ra.values.size, rb.values.size, 'NSIS resource set differs');
  const seen = new Set();
  for (const { keys, value } of ra.values.values()) {
    const target = [...keys];
    if (target[0] === 5) {
      assert(Number.isInteger(target[1]) && target[1] >= 100, 'Unsupported dialog resource');
      const oldOffset = Math.floor(target[1] / 100) * 100 - 100;
      assert(dialogMap.has(oldOffset), 'Unmapped dialog resource'); target[1] += dialogMap.get(oldOffset) - oldOffset;
    }
    const key = JSON.stringify(target); assert(!seen.has(key) && rb.values.get(key)?.value === value, 'NSIS resource differs'); seen.add(key);
  }
}
module.exports = { nsisIdentity, assertNsisSemantics };
