// Which Build.sj a file belongs to: the nearest one, searching no higher than the open folder.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'superj-project-test-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const bundle = path.join(tmp, 'toolchain.cjs');
buildSync({
    entryPoints: [fileURLToPath(new URL('../src/common/toolchain.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', outfile: bundle, logLevel: 'error',
});
const { findBuildRoot, setWorkspaceFolders } = createRequire(import.meta.url)(bundle);

// outer/Build.sj, outer/ws/app/Build.sj, and files with and without a project inside ws.
const outer = path.join(tmp, 'outer');
const ws = path.join(outer, 'ws');
const app = path.join(ws, 'app');
const inApp = path.join(app, 'src/a/b');
const loose = path.join(ws, 'loose/deep');
for (const d of [inApp, loose, path.join(outer, 'ws2')]) fs.mkdirSync(d, { recursive: true });
for (const d of [outer, app]) fs.writeFileSync(path.join(d, 'Build.sj'), 'public class Build { }\n');

test('a parent Build.sj inside the open folder is found', () => {
    setWorkspaceFolders([ws]);
    assert.equal(findBuildRoot(inApp), app);
});

test('the open folder itself is searched, also with a trailing slash', () => {
    setWorkspaceFolders([app + path.sep]);
    assert.equal(findBuildRoot(inApp), app);
});

test('a Build.sj above the open folder is not used', () => {
    setWorkspaceFolders([ws]);
    assert.equal(findBuildRoot(loose), undefined);
    assert.equal(findBuildRoot(ws), undefined);
});

test('with nested open folders the search ends at the outermost', () => {
    setWorkspaceFolders([path.join(app, 'src'), ws]);
    assert.equal(findBuildRoot(inApp), app);
});

test('a file outside every open folder is searched for all the way up', () => {
    setWorkspaceFolders([ws]);
    assert.equal(findBuildRoot(path.join(outer, 'ws2')), outer);
    setWorkspaceFolders([]);
    assert.equal(findBuildRoot(loose), outer);
});
