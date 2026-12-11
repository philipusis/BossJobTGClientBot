import { readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = fileURLToPath(new URL('../', import.meta.url));
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(item => {
    if (['.git', 'node_modules', 'logs'].includes(item.name)) return [];
    const path = join(dir, item.name);
    return item.isDirectory() ? files(path) : path.endsWith('.js') ? [path] : [];
  });
}
const paths = files(resolve(root));
for (const path of paths) {
  const result = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(1);
}
console.log(`Синтаксис: ${paths.length} JS-файлов проверено.`);
