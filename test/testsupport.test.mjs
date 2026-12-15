// `test/support/`: shared test code that // UNIT suites can use (toolchain 1.3.12073+), and that
// src/ cannot. The compiler check part is skipped when no SuperJ toolchain is installed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client, HAS_SUPERJ } from './lsp.mjs';

const FILES = {
    'Build.sj': 'public class Build {\n    static final String name = "tsdemo";\n    static final String version = "0.1.0";\n    static final String spec = "1.0";\n}\n',
    'src/myapp/Clock.sj': 'package myapp;\n\npublic interface Clock { long millis(); }\n',
    'src/myapp/Timer.sj': 'package myapp;\n\npublic class Timer {\n    static long epoch() { return 42L; }\n    static long neverUsed() { return 0L; }\n    final Clock clock;\n    public Timer(Clock clock) { this.clock = clock; }\n    public long now() { return clock.millis(); }\n}\n',
    'test/support/FakeClock.sj': 'package support;\n\npublic class FakeClock implements myapp.Clock {\n    public long t = myapp.Timer.epoch();\n    public long millis() { return t; }\n}\n',
    'test/myapp/TimerTest.sj': '// UNIT\npackage myapp;\n\nimport support.FakeClock;\nimport sj.test.Asserts;\n\nclass TimerTest {\n    @Test\n    static void readsTheClock() {\n        FakeClock c = new FakeClock();\n        support.FakeClock d = c;\n        Asserts.assertEquals(42L, new Timer(d).now());\n    }\n}\n',
};
const TIMER = 'src/myapp/Timer.sj', SUITE = 'test/myapp/TimerTest.sj';
let c, root;

before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'superj-ts-'));
    for (const [rel, text] of Object.entries(FILES)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    }
    c = new Client(root, HAS_SUPERJ ? { checkOnSave: true, checkOnType: false } : { checkOnSave: false, checkOnType: false, superjPath: '/nonexistent/superj' });
    await c.start();
    for (const rel of Object.keys(FILES)) if (rel.endsWith('.sj') && rel !== 'Build.sj') c.open(rel);
});

after(async () => {
    await c.stop();
    fs.rmSync(root, { recursive: true, force: true });
});

async function typeCompletion(rel, prefix) {
    const text = FILES[rel].replace(/\n}\n$/, `\n    ${prefix}\n}\n`);
    c.change(rel, text);
    const line = text.split('\n').findIndex(l => l.trim() === prefix);
    const r = await c.request('textDocument/completion', { textDocument: { uri: c.uri(rel) }, position: { line, character: 4 + prefix.length }, context: { triggerKind: 1 } });
    c.change(rel, FILES[rel]);
    return (r.items ?? r).map(i => i.label);
}

test('support classes are offered in suites, not in src/', async () => {
    assert.ok((await typeCompletion(SUITE, 'Fake')).includes('FakeClock'));
    assert.ok(!(await typeCompletion(TIMER, 'Fake')).includes('FakeClock'));
    // Suites are never offered: nothing imports one.
    assert.ok(!(await typeCompletion(TIMER, 'TimerT')).includes('TimerTest'));
});

test('a package-private member used only by test support code is not reported unused', async () => {
    const want = ["Method 'neverUsed()' is never used in package 'myapp'"];
    const now = () => c.diags(TIMER).filter(x => x.code === 'unused-declaration').map(d => d.message);
    await c.waitFor(() => JSON.stringify(now()) === JSON.stringify(want) || null, 3000).catch(() => { });
    assert.deepEqual(now(), want);
});

test('superj check\'s missing test/support layer does not show as errors in suites', { skip: !HAS_SUPERJ && 'no SuperJ toolchain' }, async () => {
    // A real error in the suite still shows; the support classes it uses do not.
    const bad = FILES[SUITE].replace('support.FakeClock d = c;', 'support.FakeClock d = c;\n        int oops = "x";');
    fs.writeFileSync(path.join(root, SUITE), bad);
    c.change(SUITE, bad);
    c.notify('textDocument/didSave', { textDocument: { uri: c.uri(SUITE) } });
    const ds = await c.waitFor(() => { const d = c.diags(SUITE).filter(x => x.severity === 1); return d.length ? d : null; }, 30000);
    assert.deepEqual(ds.map(d => d.message), ["incompatible types: cannot convert from 'String' to 'int'"]);
});
