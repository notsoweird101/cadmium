import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const backend = fileURLToPath(new URL('../../', import.meta.url));
const guide = await readFile(path.join(backend, 'docs/jobs/CONVERSION.md'), 'utf8');
async function inventory(directory) {
  const files = [];
  for (const entry of await readdir(path.join(backend, directory), { withFileTypes: true })) {
    if (['node_modules', 'artifacts'].includes(entry.name)) continue;
    assert.ok(!entry.isSymbolicLink(), 'Authored source inventory cannot contain symlinks');
    const name = `${directory}/${entry.name}`;
    if (entry.isDirectory()) files.push(...await inventory(name));
    else files.push(name);
  }
  return files;
}
const files = [...await inventory('converter'), 'cadmium_api/job_conversion.py', 'tests/test_job_conversion.py'].sort();
const coverage = new Map();
for (const line of guide.split('\n')) {
  const match = /^\| `([^`]+)` \| (\d+)-(\d+) \| (.+) \|$/.exec(line);
  if (!match) continue;
  const [, filename, start, end, explanation] = match;
  assert.ok(files.includes(filename), `Unknown explained file: ${filename}`);
  assert.ok(explanation.length >= 35, `Missing substantive explanation: ${filename}:${start}`);
  if (!coverage.has(filename)) coverage.set(filename, []);
  coverage.get(filename).push([Number(start), Number(end)]);
}
assert.deepEqual([...coverage.keys()].sort(), files, 'Every authored file, fixture, lockfile, and test must be explained');
let total = 0;
for (const filename of files) {
  const lines = (await readFile(path.join(backend, filename), 'utf8')).split('\n').length;
  let next = 1;
  for (const [start, end] of coverage.get(filename)) {
    assert.equal(start, next, `Gap or overlap in ${filename}`);
    assert.ok(end >= start && end <= lines, `Invalid range in ${filename}`);
    next = end + 1;
  }
  assert.equal(next, lines + 1, `Unexplained trailing lines in ${filename}`);
  total += lines;
}
console.log(`Explained ${total} editor lines in ${files.length} authored files, including tests and generated STEP/lockfile text.`);
