// Model-free public stdio contract fixture. Never invokes an AI CLI.
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const [mode = 'echo', ...args] = process.argv.slice(2);
if (mode === 'descendant') {
  // Materialize Node's lazy stdout/stderr streams before the parent exits.
  process.stdout.write('descendant-ready');
  process.stderr.write('private-descendant-ready');
  setInterval(() => { process.stdout.write('.'); process.stderr.write('.'); }, 50);
} else if (mode === 'hang' || mode === 'parent-exit') {
  // Bypass Node's own parent-lifetime job, not the adapter's owned Windows Job.
  const child = spawn(process.execPath, [__filename, 'descendant'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
  if (args[0]) fs.writeFileSync(args[0], JSON.stringify({ pid: process.pid, descendant: child.pid }));
  process.stdout.write('ready');
  if (mode === 'parent-exit') setTimeout(() => process.exit(0), 200);
  setInterval(() => {}, 1000);
} else {
  (async () => {
    if (mode === 'early') {
      await new Promise(resolve => process.stdout.write('x'.repeat(256 * 1024), resolve));
    }
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input = Buffer.concat(chunks).toString('utf8');
    switch (mode) {
      case 'echo': process.stdout.write(JSON.stringify({ input, args, cwd: process.cwd(), model: process.env.SELECT2AI_MODEL ?? null })); break;
      case 'markdown': {
        const messages = input.startsWith('Conversation transcript (JSON,') ? JSON.parse(input.slice(input.indexOf('\n') + 1)) : [{role:'user',content:input}];
        const last = messages.at(-1).content;
        require('./artifact-output')(last);
        process.stdout.write('# 自定义 CLI 演示\n\n');
        await new Promise(resolve => setTimeout(resolve, 500));
        if (last.includes('cli-hang')) { setInterval(() => {}, 1000); break; }
        if (last.includes('cli-error')) { process.stderr.write('PRIVATE_SECRET'); process.exitCode=7; break; }
        process.stdout.write('**最终回答**：语料与译法。\n\n用户轮数：'+messages.filter(m=>m.role==='user').length);
        break;
      }
      case 'split':
        for (const byte of Buffer.from('中文🙂')) {
          process.stdout.write(Buffer.from([byte]));
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        break;
      case 'invalid': process.stdout.write(Buffer.from([0xff])); break;
      case 'truncated': process.stdout.write(Buffer.from([0xe4, 0xb8])); break;
      case 'empty': break;
      case 'nonzero': process.stderr.write('PRIVATE_SECRET'); process.stdout.write('preview'); process.exitCode = 7; break;
      case 'large': process.stdout.write('x'.repeat(2 * 1024 * 1024 + 1)); break;
      case 'early': process.stdout.write(String(Buffer.byteLength(input))); break;
      case 'stderr': process.stderr.write('PRIVATE_SECRET'.repeat(100000)); process.stdout.write('ok'); break;
      default: throw new Error('unknown fixture mode');
    }
  })().catch(() => { process.exitCode = 9; });
}
