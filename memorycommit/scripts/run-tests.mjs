// Lean in-process test runner: Node's --test directory mode spawns worker
// processes, which some Windows sandboxes block with EPERM. Importing every
// compiled test file directly still runs node:test with the same assertions
// and a non-zero exit code on failure.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const testsRoot = fileURLToPath(new URL('../dist/tests', import.meta.url));

function collect(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...collect(path));
    else if (path.endsWith('.test.js')) files.push(path);
  }
  return files.sort();
}

for (const file of collect(testsRoot)) {
  await import(pathToFileURL(file).href);
}
