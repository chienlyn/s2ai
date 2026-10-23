#!/usr/bin/env node
'use strict';
// Build-time only: node scripts/prepare-ocr-runtime.cjs [--visual-studio-redist <CRT folder>]
// Never installs packages, modifies PATH, or reads user screenshots. Native assets are ignored.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const output = path.join(root, '.amp', 'in', 'ocr-runtime');
const cache = path.join(root, '.amp', 'in', 'ocr-runtime-downloads');
const manifestPath = path.join(__dirname, 'prepare-ocr-runtime.manifest.json');
const manifestBytes = fs.readFileSync(manifestPath);
const manifest = JSON.parse(manifestBytes);
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const args = process.argv.slice(2);
let redist;
if (args.length) {
  if (args.length !== 2 || args[0] !== '--visual-studio-redist') {
    throw new Error('Usage: node scripts/prepare-ocr-runtime.cjs [--visual-studio-redist <CRT folder>]');
  }
  redist = path.resolve(args[1]);
}
function findRedist() {
  if (redist) return redist;
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)) {
    const installations = path.join(base, 'Microsoft Visual Studio', '2022');
    if (!fs.existsSync(installations)) continue;
    for (const edition of fs.readdirSync(installations)) {
      const candidate = path.join(installations, edition, 'VC', 'Redist', 'MSVC', '14.44.35112', 'x64', 'Microsoft.VC143.CRT');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  throw new Error('Pinned Visual Studio release CRT not found. Supply --visual-studio-redist pointing to the licensed toolchain VC/Redist/MSVC/14.44.35112/x64/Microsoft.VC143.CRT folder. No installer is run.');
}
function safeRelative(name) {
  if (!name || name.includes('\\') || path.isAbsolute(name) || name.split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error(`Unsafe manifest path: ${name}`);
  }
  return name;
}
function verify(bytes, expected, label) {
  if (sha256(bytes) !== expected) throw new Error(`SHA256 mismatch: ${label}; no replacement accepted.`);
  return bytes;
}
async function sourceBytes(source) {
  const cached = path.join(cache, `${source.id.replace(/[^a-zA-Z0-9._-]/g, '_')}.bin`);
  if (fs.existsSync(cached)) return verify(fs.readFileSync(cached), source.sha256, source.id);
  let bytes;
  if (source.localVisualStudioRedist) {
    bytes = fs.readFileSync(path.join(findRedist(), safeRelative(source.localVisualStudioRedist)));
  } else {
    if (!source.url || !source.url.startsWith('https://')) throw new Error('HTTPS URL required.');
    const response = await fetch(source.url, { signal: AbortSignal.timeout(120000) });
    if (!response.ok) throw new Error(`${source.id}: HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  verify(bytes, source.sha256, source.id);
  fs.writeFileSync(cached, bytes, { flag: 'wx' });
  return bytes;
}
function extractZipMember(archive, member) {
  // Fixed member only; do not extract the archive tree or allow archive path traversal.
  // Windows PowerShell ships with supported Windows; no third-party unzip dependency.
  const script = `Add-Type -AssemblyName System.IO.Compression.FileSystem\n$zip = [IO.Compression.ZipFile]::OpenRead($env:SELECT2AI_OCR_ARCHIVE)\ntry {\n $entry = $zip.GetEntry($env:SELECT2AI_OCR_MEMBER)\n if ($null -eq $entry -or $entry.Length -gt 33554432) { throw 'Missing/oversized OCR archive member' }\n $inputStream = $entry.Open()\n try { $outStream = [Console]::OpenStandardOutput(); $inputStream.CopyTo($outStream) } finally { $inputStream.Dispose() }\n} finally { $zip.Dispose() }`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, SELECT2AI_OCR_ARCHIVE: archive, SELECT2AI_OCR_MEMBER: member },
    windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30000,
  });
  if (result.error || result.status !== 0) throw new Error(`Cannot read pinned archive member ${member}: ${result.error || result.stderr.toString()}`);
  return result.stdout;
}
(async () => {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Prepare OCR runtime on Windows x64.');
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  const sources = new Map(manifest.sources.map(s => [s.id, s]));
  const downloaded = new Map();
  for (const file of manifest.files) {
    const destination = path.join(output, safeRelative(file.path));
    if (fs.existsSync(destination)) {
      verify(fs.readFileSync(destination), file.sha256, file.path);
      continue;
    }
    let bytes;
    if (typeof file.content === 'string') {
      bytes = Buffer.from(file.content, 'utf8');
    } else {
      const source = sources.get(file.source);
      if (!source) throw new Error(`Missing source for ${file.path}`);
      if (!downloaded.has(source.id)) downloaded.set(source.id, await sourceBytes(source));
      bytes = downloaded.get(source.id);
      if (file.archivePath) {
        const archivePath = path.join(cache, `${source.id.replace(/[^a-zA-Z0-9._-]/g, '_')}.bin`);
        bytes = extractZipMember(archivePath, safeRelative(file.archivePath));
      }
    }
    verify(bytes, file.sha256, file.path);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, bytes, { flag: 'wx' });
  }
  fs.writeFileSync(path.join(output, 'manifest.json'), manifestBytes);
  console.log(`Prepared ${manifest.files.length} pinned OCR files in ${output}`);
  console.log(`Manifest SHA256: ${sha256(manifestBytes)}`);
  console.log('Local development assets ready. External redistribution remains subject to the included Microsoft/third-party license terms.');
})().catch(error => { console.error(error.message); process.exitCode = 1; });
