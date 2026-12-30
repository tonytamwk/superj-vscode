// Allocation hints: `superj compile --dump-escape --report-carve-outs`, shown at the end of the
// lines it reports on. A stand-in `superj` prints a canned report, so this runs without a
// toolchain; the last test uses the real compiler when there is one.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client, HAS_SUPERJ } from './lsp.mjs';

const MAIN = `package app;

class Point {
    int x, y;
    Point(int x, int y) { this.x = x; this.y = y; }
}

public class Main {
    static Point kept;

    static int sum(int n) {
        int s = 0;
        for (int i = 0; i < n; i++) {
            Point p = new Point(i, i);
            s += p.x;
        }
        return s;
    }

    static void keep(int v) { kept = new Point(v, 0); }

    public static void main(String[] args) {
        arena a {
            keep(sum(3));
        }
    }
}
`;

const REPORT = `== escape decisions: Main.sum  [src/app/Main.sj] ==
  14:32  Point (line 14) kind=new  file=src/app/Main.sj  block=- depth=0 loop=1 bind=p  -> STACK
== escape decisions: Main.keep  [src/app/Main.sj] ==
  20:47  Point (line 20) kind=new  file=src/app/Main.sj  block=- depth=0 loop=0 bind=- escapesDirectly esc=assumed  -> GLOBAL(fallback: no-owner-record)
== escape decisions: Main.main  [src/app/Main.sj] ==
src/app/Main.sj:24:13: carve-out: Main.keep is carved out of an arena block -- not C1: the callee may keep what it allocates
  carved 24:13  Main.keep  (not C1: the callee may keep what it allocates; out of an arena block)  [src/app/Main.sj]
src/app/Main.sj:1:1: error: no main method (entry point) found (SPEC §10.2)
`;

let c, root, bin;

function project(dir) {
    fs.mkdirSync(path.join(dir, 'src', 'app'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Build.sj'), 'public class Build {\n    static final String name = "alloc";\n    static final String version = "0.1.0";\n    static final String spec = "1.0";\n    static final String entry = "app.Main";\n}\n');
    fs.writeFileSync(path.join(dir, 'src', 'app', 'Main.sj'), MAIN);
}

before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'superj-alloc-'));
    project(root);
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'superj-fake-'));
    const fake = path.join(bin, 'superj');
    fs.writeFileSync(path.join(bin, 'report.txt'), REPORT);
    fs.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(path.join(bin, 'calls.txt'))}, args.join(' ') + '\\n');
if (args[0] === 'sources') console.log(JSON.stringify({ root: process.cwd(), rootSources: [path.join(process.cwd(), 'src/app/Main.sj')], dependencies: [] }));
else if (args[0] === 'compile') { process.stdout.write(fs.readFileSync(${JSON.stringify(path.join(bin, 'report.txt'))}, 'utf8')); process.exit(1); }
`);
    fs.chmodSync(fake, 0o755);
    c = new Client(root, { checkOnSave: false, checkOnType: false, superjPath: fake });
    await c.start();
});

after(async () => {
    await c.stop();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
});

const REL = 'src/app/Main.sj';
async function hints() {
    const r = await c.request('textDocument/inlayHint', { textDocument: { uri: c.uri(REL) }, range: { start: { line: 0, character: 0 }, end: { line: 40, character: 0 } } });
    return r.filter(h => /→|✂/.test(h.label)).map(h => ({ line: h.position.line + 1, character: h.position.character, label: h.label, tooltip: h.tooltip.value }));
}

test('turning allocation hints on runs the report and labels the lines it covers', async () => {
    c.open(REL, MAIN);
    assert.deepEqual(await hints(), []);
    const r = await c.request('superj/allocations', { uri: c.uri(REL) });
    assert.deepEqual(r, { shown: true, allocations: 2, carveOuts: 1 });
    const calls = fs.readFileSync(path.join(bin, 'calls.txt'), 'utf8');
    assert.match(calls, /^compile .*src\/app\/Main\.sj.* --dump-escape --report-carve-outs --output /m);
    const h = await hints();
    assert.deepEqual(h.map(x => [x.line, x.label]), [
        [14, 'Point → stack'],
        [20, 'Point → global (fallback: no-owner-record), unproven'],
        [24, 'Main.keep ✂ carved out of an arena block'],
    ]);
    // At the end of the line.
    assert.equal(h[0].character, MAIN.split('\n')[13].length);
    assert.match(h[0].tooltip, /in a loop \(depth 1\); bound to `p`/);
    assert.match(h[1].tooltip, /could not prove it stays/);
    assert.match(h[2].tooltip, /not C1: the callee may keep what it allocates/);
});

test('an edited line loses its hint until the next report; turning hints off clears them', async () => {
    const edited = MAIN.replace('Point p = new Point(i, i);', 'Point p = new Point(i, i + 1);');
    c.change(REL, edited);
    assert.deepEqual((await hints()).map(x => x.line), [20, 24]);
    c.change(REL, MAIN);
    assert.equal((await hints()).length, 3);
    assert.deepEqual(await c.request('superj/allocations', { uri: c.uri(REL) }), { shown: false, allocations: 0, carveOuts: 0 });
    assert.deepEqual(await hints(), []);
});

test('a report stopped by compile errors says so, and shows nothing', async () => {
    fs.writeFileSync(path.join(bin, 'report.txt'), 'src/app/Main.sj:14:23: error[E_NO_FIELD]: no field \'z\' in class \'Point\'\n');
    const r = await c.request('superj/allocations', { uri: c.uri(REL), show: true });
    assert.equal(r.allocations, 0);
    assert.match(r.error, /needs the code to compile: Main\.sj:14: no field 'z'/);
    assert.deepEqual(await hints(), []);
    fs.writeFileSync(path.join(bin, 'report.txt'), REPORT);
});

test('the real compiler: a loop-local object goes on the stack', { skip: !HAS_SUPERJ && 'no SuperJ toolchain' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superj-alloc-real-'));
    project(dir);
    const real = new Client(dir, { checkOnSave: false, checkOnType: false });
    try {
        await real.start();
        real.open(REL, MAIN);
        const r = await real.request('superj/allocations', { uri: real.uri(REL) });
        assert.ok(r.shown && !r.error, JSON.stringify(r));
        const h = await real.request('textDocument/inlayHint', { textDocument: { uri: real.uri(REL) }, range: { start: { line: 0, character: 0 }, end: { line: 40, character: 0 } } });
        assert.ok(h.some(x => x.position.line === 13 && x.label === 'Point → stack'), JSON.stringify(h.map(x => x.label)));
    } finally {
        await real.stop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
