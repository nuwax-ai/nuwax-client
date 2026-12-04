import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import nsis from '../nuwa-electron-shell/crates/agent-electron-client/scripts/build/nsis-provenance.cjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nsis-proof-'));
  try { run(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function installer({ payload = Buffer.from('original'), relocated = false, modifiedOpcode = false, destination = 'safe', stubChange = false, size = 1024, estimatedSize = Math.round(size / 1024), conditionalOverwrite = false } = {}) {
  const stub = Buffer.alloc(512); stub.write('MZ'); stub.writeUInt32LE(64, 60); stub.write('PE\0\0', 64);
  stub.writeUInt16LE(0x14c, 68); stub.writeUInt16LE(1, 70); stub.writeUInt16LE(224, 84); stub.writeUInt16LE(0x10b, 88);
  stub.writeUInt32LE(512, 312 + 16); stub.writeUInt32LE(0, 312 + 20); if (stubChange) stub[450] = 42;
  const ceil = Math.ceil(size / 1024);
  const entries = 300 + 16408, strings = entries + 56, text = Buffer.from(`${destination}\0${ceil}\0${estimatedSize === ceil ? '' : estimatedSize + '\0'}`, 'utf16le');
  const header = Buffer.alloc(strings + text.length);
  for (const [index, offset, count] of [[0,300,0],[1,300,1],[2,entries,2],[3,strings,0],[4,header.length,0]]) {
    header.writeUInt32LE(offset, 4 + index * 8); header.writeUInt32LE(count, 8 + index * 8);
  }
  header.writeUInt32LE(relocated ? 8 : 4, 320); // section display size
  header.writeUInt32LE(20, entries); header.writeUInt32LE(relocated ? 8 : 0, entries + 12);
  if (conditionalOverwrite) header.writeUInt32LE(3, entries + 4);
  header.writeUInt32LE(relocated ? 100 : 1, entries + 16); header.writeUInt32LE(relocated ? 200 : 2, entries + 20);
  header.writeUInt32LE(modifiedOpcode ? 23 : 1, entries + 28); text.copy(header, strings);
  const packed = deflateRawSync(header), first = Buffer.alloc(32);
  Buffer.from('efbeadde4e756c6c736f6674496e7374','hex').copy(first,4); first.writeUInt32LE(header.length,20); first.writeUInt32LE(packed.length + 0x80000000,28);
  const bytes = deflateRawSync(payload), chunk = Buffer.alloc(4); chunk.writeUInt32LE(bytes.length + 0x80000000);
  return Buffer.concat([stub,first,packed,Buffer.alloc(relocated ? 8 : 0),chunk,bytes]);
}
test('compiled NSIS proof accepts relocated, re-signed payload with refreshed size and time metadata', () => fixture(dir => {
  const before = Buffer.from('original'), after = Buffer.from('signed-original');
  const compare = (name, options, bytes) => {
    const file = path.join(dir,name); fs.writeFileSync(file,installer(options));
    return nsis.nsisIdentity(file,{payloads:{file:{sha256:hash(bytes),pe:{normalizedSha256:'same-code'}}},applicationSize:options.size});
  };
  assert.deepEqual(compare('before.exe',{payload:before,size:1024},before), compare('after.exe',{payload:after,relocated:true,size:2048},after));
}));
test('compiled proof normalizes both SDK size estimates at their verified rounding boundaries', () => fixture(dir => {
  const file=path.join(dir,'setup.exe');
  const compare = size => {
    fs.writeFileSync(file,installer({size}));
    return nsis.nsisIdentity(file,{payloads:{file:{sha256:hash(Buffer.from('original'))}},applicationSize:size});
  };
  assert.deepEqual(compare(1025),compare(2049));
  assert.deepEqual(compare(2376603960),compare(2382885226));
}));
test('missing, ambiguous or unverified size estimates cannot broaden the compiled source proof', () => fixture(dir => {
  const file=path.join(dir,'setup.exe'),payloads={file:{sha256:hash(Buffer.from('original'))}};
  for (const changes of [{estimatedSize:'wrong'},{destination:'1'}]) {
    fs.writeFileSync(file,installer({size:1025,...changes}));
    assert.throws(()=>nsis.nsisIdentity(file,{payloads,applicationSize:1025}),/Missing or ambiguous/);
  }
  fs.writeFileSync(file,installer());
  for (const size of [0,-1,NaN,1.5,Number.MAX_SAFE_INTEGER+1])
    assert.throws(()=>nsis.nsisIdentity(file,{payloads,applicationSize:size}),/Invalid verified application/);
}));
test('same extracted file set cannot hide modified delete instructions, destinations or native stub', () => fixture(dir => {
  const options={payloads:{file:{sha256:hash(Buffer.from('original'))}},applicationSize:1024};
  const compare = changes => {const file=path.join(dir,'setup.exe');fs.writeFileSync(file,installer(changes));return nsis.nsisIdentity(file,options);};
  const baseline=compare({});
  for(const changes of [{modifiedOpcode:true},{destination:'evil'},{stubChange:true}]) assert.notDeepEqual(compare(changes),baseline);
}));
test('every File instruction binds to verified payload bytes and preserves conditional overwrite times', () => fixture(dir => {
  const file=path.join(dir,'setup.exe');fs.writeFileSync(file,installer({payload:Buffer.from('unverified')}));
  assert.throws(()=>nsis.nsisIdentity(file,{payloads:{file:{sha256:hash(Buffer.from('original'))}},applicationSize:1024}),/unverified payload/);
  const options={payloads:{file:{sha256:hash(Buffer.from('original'))}},applicationSize:1024};
  fs.writeFileSync(file,installer({conditionalOverwrite:true}));const before=nsis.nsisIdentity(file,options);
  fs.writeFileSync(file,installer({conditionalOverwrite:true,relocated:true}));
  assert.notDeepEqual(nsis.nsisIdentity(file,options),before,'conditional overwrite timestamps affect runtime behavior');
}));
test('unknown NSIS layouts fail before accepting a source proof', () => fixture(dir => {
  const file=path.join(dir,'setup.exe'), bytes=installer();bytes[512+4]^=1;fs.writeFileSync(file,bytes);
  assert.throws(()=>nsis.nsisIdentity(file,{payloads:{},applicationSize:1024}),/Missing NSIS/);
}));

function localizedDetails(swapped = false) {
  const stub = Buffer.alloc(1024); stub.write('MZ'); stub.writeUInt32LE(64,60); stub.write('PE\0\0',64);
  stub.writeUInt16LE(0x14c,68); stub.writeUInt16LE(1,70); stub.writeUInt16LE(224,84); stub.writeUInt16LE(0x10b,88);
  stub.writeUInt32LE(0x1000,88+96+16);
  const sec=312; stub.write('.rsrc',sec); stub.writeUInt32LE(512,sec+8); stub.writeUInt32LE(0x1000,sec+12);
  stub.writeUInt32LE(512,sec+16); stub.writeUInt32LE(512,sec+20); stub.writeUInt32LE(0x40000040,sec+36);
  const base=512;
  const dir=(off,entries)=>{stub.writeUInt16LE(entries.length,base+off+14);entries.forEach(([k,v],i)=>{stub.writeUInt32LE(k,base+off+16+i*8);stub.writeUInt32LE(v>>>0,base+off+20+i*8);});};
  dir(0,[[5,0x80000020]]);dir(0x20,[[103,0x80000040],[203,0x80000060]]);
  dir(0x40,[[1033,0x80]]);dir(0x60,[[1033,0x90]]);
  stub.writeUInt32LE(0x10c0,base+0x80);stub.writeUInt32LE(4,base+0x84);
  stub.writeUInt32LE(0x10c8,base+0x90);stub.writeUInt32LE(4,base+0x94);
  stub.write(swapped?'BBBB':'AAAA',base+0xc0);stub.write(swapped?'AAAA':'BBBB',base+0xc8);
  const header=Buffer.alloc(216),strings=108,languages=180;
  Buffer.from(swapped?'dog\0cat\0':'cat\0dog\0','utf16le').copy(header,strings+2);
  const row=(pos,lang,dialog,index)=>{header.writeUInt16LE(lang,pos);header.writeInt32LE(dialog,pos+2);header.writeInt32LE(index,pos+10);};
  row(180,1033,swapped?100:0,swapped?5:1);row(198,2052,swapped?0:100,swapped?1:5);
  return {stub,header,entries:80,count:1,strings,languages,langCount:2,languageEnd:216};
}
test('localized NSIS comparison accepts reordered resources while rejecting changed behavior', () => {
  const original=localizedDetails(), equivalent=localizedDetails(true);
  nsis.assertNsisSemantics(original,equivalent);
  const changedInstruction=localizedDetails(true);changedInstruction.header.writeInt32LE(9,84);
  assert.throws(()=>nsis.assertNsisSemantics(original,changedInstruction),/non-language/);
  const changedText=localizedDetails(true);changedText.header.writeUInt16LE('X'.charCodeAt(0),110);
  assert.throws(()=>nsis.assertNsisSemantics(original,changedText),/language strings/);
  const changedDialog=localizedDetails(true);changedDialog.stub.write('EVIL',512+0xc8);
  assert.throws(()=>nsis.assertNsisSemantics(original,changedDialog),/resource differs/);
  const changedCode=localizedDetails(true);changedCode.stub[400]=1;
  assert.throws(()=>nsis.assertNsisSemantics(original,changedCode),/native stub/);
  const left=localizedDetails(),right=localizedDetails(true);left.header.writeInt32LE(1,84);right.header.writeInt32LE(1,84);
  assert.throws(()=>nsis.assertNsisSemantics(left,right),/direct string differs/);
});
