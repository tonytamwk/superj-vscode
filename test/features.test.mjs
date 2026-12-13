// Language features over the structural index: no SuperJ toolchain needed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { applyEdits, Client, copyFixtures, pos } from './lsp.mjs';

const MAIN = 'app/src/app/Main.sj';
let c, main, root;

before(async () => {
    root = copyFixtures();
    // No toolchain lookups or checks here: compiler-backed behavior is in check.test.mjs.
    c = new Client(root, { checkOnSave: false, checkOnType: false, superjPath: '/nonexistent/superj' });
    await c.start();
    main = c.open(MAIN);
});

after(async () => {
    await c.stop();
    fs.rmSync(root, { recursive: true, force: true });
});

const at = (needle, delta = 0, nth = 0) => ({ textDocument: { uri: c.uri(MAIN) }, position: pos(main, needle, delta, nth) });
const file = loc => loc.uri.split('/').pop();

test('document symbols', async () => {
    const syms = await c.request('textDocument/documentSymbol', { textDocument: { uri: c.uri(MAIN) } });
    assert.deepEqual(syms.map(s => [s.name, s.children.map(k => k.name)]), [['Main', ['main']]]);
});

test('go to definition: a type and a method', async () => {
    assert.equal(file(await c.request('textDocument/definition', at('Point p', 1))), 'Point.sj');
    const d = await c.request('textDocument/definition', at('dist2', 1));
    assert.equal(file(d), 'Point.sj');
    assert.equal(d.range.start.line, 9);
});

test('hover shows the signature and doc comment', async () => {
    const h = await c.request('textDocument/hover', at('Shape s', 1));
    assert.match(h.contents.value, /interface app\.Shape/);
    assert.match(h.contents.value, /Something with an area/);
});

test('member completion after a dot', async () => {
    const r = await c.request('textDocument/completion', { ...at('p.dist2', 2), context: { triggerKind: 1 } });
    const labels = (r.items ?? r).map(i => i.label);
    for (const l of ['dist2', 'x', 'y']) assert.ok(labels.includes(l), l);
});

test('signature help in a constructor call', async () => {
    const h = await c.request('textDocument/signatureHelp', at('new Point(1', 10));
    assert.equal(h.signatures[0].label, 'public Point(int x, int y)');
    assert.equal(h.activeParameter, 0);
});

test('references across files, tests included', async () => {
    const refs = await c.request('textDocument/references', { ...at('dist2', 1), context: { includeDeclaration: true } });
    assert.deepEqual(refs.map(file).sort(), ['Main.sj', 'Point.sj', 'PointTest.sj']);
});

test('rename a type renames its file too', async () => {
    const e = await c.request('textDocument/rename', { ...at('Point p', 1), newName: 'Pt' });
    const renames = e.documentChanges.filter(x => x.kind === 'rename');
    assert.equal(renames.length, 1);
    assert.match(renames[0].newUri, /Pt\.sj$/);
    assert.ok(e.documentChanges.some(x => x.textDocument?.uri.endsWith('PointTest.sj')));
});

test('SDK declarations cannot be renamed', async () => {
    await assert.rejects(c.request('textDocument/prepareRename', at('String[]', 1)), /workspace/);
});

test('go to implementation: interface and method', async () => {
    const types = await c.request('textDocument/implementation', at('Shape s', 1));
    assert.deepEqual(types.map(file), ['Circle.sj']);
    const methods = await c.request('textDocument/implementation', at('s.area', 3));
    assert.equal(methods.length, 1);
    assert.equal(file(methods[0]), 'Circle.sj');
    assert.equal(methods[0].range.start.line, 7);
});

test('go to type definition', async () => {
    assert.equal(file(await c.request('textDocument/typeDefinition', at('s.area', 0))), 'Shape.sj');
    assert.equal(file(await c.request('textDocument/typeDefinition', at('q);', 0))), 'Point.sj');
    assert.equal(await c.request('textDocument/typeDefinition', at('d =', 0)), null);  // int
});

test('Run / Debug CodeLens on main', async () => {
    const lenses = await c.request('textDocument/codeLens', { textDocument: { uri: c.uri(MAIN) } });
    assert.deepEqual(lenses.map(l => l.command.command), ['superj.run', 'superj.debug']);
    assert.equal(lenses[0].command.arguments[1], 'app.Main');
});

test('unit suites for the Test Explorer', async () => {
    const suites = await c.request('superj/unitSuites', {});
    assert.deepEqual(suites.map(s => [s.label, s.cases.map(k => k.name)]), [['PointTest', ['distIsZero']]]);
});

test('unused imports are reported, removed and organized', async () => {
    const d = await c.waitFor(() => c.diags(MAIN).find(x => x.code === 'unused-import'));
    assert.match(d.message, /sj\.util\.ArrayList/);
    assert.deepEqual(d.tags, [1]);
    assert.equal(c.diags(MAIN).filter(x => x.code === 'unused-import').length, 1);  // lib.Util is used

    const fixes = await c.request('textDocument/codeAction', {
        textDocument: { uri: c.uri(MAIN) }, range: d.range, context: { diagnostics: [d], only: ['quickfix'] },
    });
    assert.equal(fixes[0].title, 'Remove unused import');
    const removed = applyEdits(main, fixes[0].edit.changes[c.uri(MAIN)]);
    assert.ok(!removed.includes('ArrayList') && removed.includes('import lib.Util;'));

    const org = await c.request('textDocument/codeAction', {
        textDocument: { uri: c.uri(MAIN) }, range: d.range, context: { diagnostics: [], only: ['source.organizeImports'] },
    });
    assert.equal(org[0].title, 'Organize imports');
    const organized = applyEdits(main, org[0].edit.changes[c.uri(MAIN)]);
    assert.match(organized, /^package app;\n\nimport lib\.Util;\n\npublic class Main/);
});

test('organize imports sorts, dedupes and puts statics last', async () => {
    const rel = 'app/src/app/Messy.sj';
    const text = 'package app;\n\nimport static lib.Util.twice;\nimport lib.Util;\nimport app.Point;\nimport lib.Util;\n\nclass Messy {\n    Point p;\n    int a = twice(1) + Util.twice(2);\n}\n';
    c.open(rel, text);
    const org = await c.request('textDocument/codeAction', {
        textDocument: { uri: c.uri(rel) }, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
        context: { diagnostics: [], only: ['source.organizeImports'] },
    });
    assert.equal(applyEdits(text, org[0].edit.changes[c.uri(rel)]).split('\n\nclass')[0],
        'package app;\n\nimport app.Point;\nimport lib.Util;\n\nimport static lib.Util.twice;');
});

test('misplaced requires clause is flagged', async () => {
    const rel = 'app/src/app/Bad.sj';
    c.open(rel, 'package app;\nclass Bad {\n    int f(int a) { return a; }\n    requires a > 0;\n}\n');
    const d = await c.waitFor(() => c.diags(rel).find(x => /requires/.test(x.message)));
    assert.equal(d.range.start.line, 3);
});

test('Build.sj validation and completion', async () => {
    const rel = 'app/Build.sj';
    const text = c.read(rel).replace('};', '};\n    static final String[] capabilities = { "app", "console,bogus" };');
    c.open(rel, text);
    const d = await c.waitFor(() => c.diags(rel).find(x => /bogus/.test(x.message)));
    assert.equal(d.source, 'Build.sj');
    const items = await c.request('textDocument/completion', {
        textDocument: { uri: c.uri(rel) }, position: pos(text, 'console', 1), context: { triggerKind: 1 },
    });
    assert.ok(items.map(i => i.label).includes('fs.read'));
});
