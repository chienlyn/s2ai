const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'dist');

// dist is disposable: every build recreates it from frontend sources.
fs.rmSync(output, { recursive: true, force: true });
fs.cpSync(path.join(root, 'frontend'), output, { recursive: true });
esbuild.buildSync({
  entryPoints: [path.join(root, 'frontend', 'markdown.js')],
  bundle: true,
  format: 'iife',
  globalName: 'MarkdownView',
  outfile: path.join(output, 'markdown.js'),
  logLevel: 'info',
});
