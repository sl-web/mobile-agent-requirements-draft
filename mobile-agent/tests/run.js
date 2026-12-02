import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = new URL('.', import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort();

let pass = 0;
let fail = 0;
const failures = [];

console.log(`\n运行测试（${files.length} 个文件）\n`);

for (const file of files) {
  const mod = await import(new URL(file, dir));
  const list = mod.default ?? [];
  console.log(`\x1b[1m${file}\x1b[0m`);
  for (const t of list) {
    const started = Date.now();
    try {
      await t.fn();
      pass++;
      console.log(`  \x1b[32m✓\x1b[0m ${t.name} \x1b[2m${Date.now() - started}ms\x1b[0m`);
    } catch (err) {
      fail++;
      failures.push({ file, name: t.name, err });
      console.log(`  \x1b[31m✗ ${t.name}\x1b[0m`);
      console.log(`    \x1b[31m${String(err.message).split('\n')[0]}\x1b[0m`);
    }
  }
}

console.log(`\n${pass} 通过 · ${fail} 失败\n`);
if (fail) {
  for (const f of failures) {
    console.log(`\x1b[31m${f.file} · ${f.name}\x1b[0m`);
    console.log(f.err.stack?.split('\n').slice(0, 4).join('\n'));
  }
  process.exit(1);
}
