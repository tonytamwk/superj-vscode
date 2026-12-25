// Language features over the structural index: no SuperJ toolchain needed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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
    const lenses = (await c.request('textDocument/codeLens', { textDocument: { uri: c.uri(MAIN) } })).filter(l => l.command);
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

// ---------------------------------------------------------------------------------------------
// Semantic tokens and inlay hints

const LEGEND_TYPES = ['namespace', 'class', 'interface', 'enum', 'struct', 'typeParameter', 'parameter', 'variable', 'property', 'enumMember', 'method'];
const LEGEND_MODS = ['declaration', 'static', 'readonly', 'defaultLibrary'];

/** Decode semantic tokens into `text → type[.mod…]`, in order. */
function decode(text, data) {
    const lines = text.split('\n');
    const out = [];
    let line = 0, ch = 0;
    for (let i = 0; i < data.length; i += 5) {
        line += data[i];
        ch = data[i] ? data[i + 1] : ch + data[i + 1];
        const mods = LEGEND_MODS.filter((_, b) => data[i + 4] & (1 << b));
        out.push([lines[line].substr(ch, data[i + 2]), [LEGEND_TYPES[data[i + 3]], ...mods].join('.')]);
    }
    return out;
}

test('semantic tokens classify types, members, locals and packages', async () => {
    const r = await c.request('textDocument/semanticTokens/full', { textDocument: { uri: c.uri(MAIN) } });
    const toks = decode(main, r.data);
    const first = name => toks.find(([t]) => t === name)?.[1];
    assert.equal(first('lib'), 'namespace');               // import lib.Util
    assert.equal(first('Util'), 'class');
    assert.equal(first('Main'), 'class.declaration');
    assert.equal(first('main'), 'method.declaration.static');
    assert.equal(first('args'), 'parameter.declaration');
    assert.equal(first('Point'), 'class');
    assert.equal(first('p'), 'variable.declaration');
    assert.equal(first('dist2'), 'method');
    assert.equal(first('twice'), 'method.static');
    assert.equal(first('Shape'), 'interface');
    assert.equal(first('System'), 'class.defaultLibrary');
    // Later uses of a local are not declarations.
    assert.deepEqual(toks.filter(([t]) => t === 'd').map(x => x[1]), ['variable.declaration', 'variable']);
});

test('semantic tokens: fields, enum constants and type parameters', async () => {
    const rel = 'app/src/app/Box.sj';
    const text = 'package app;\n\npublic class Box<T> {\n    enum Color { RED, GREEN }\n    static final int MAX = 3;\n    T item;\n    Color c = Color.RED;\n    T get(int i) { int j = i + MAX; return item; }\n}\n';
    c.open(rel, text);
    const r = await c.request('textDocument/semanticTokens/full', { textDocument: { uri: c.uri(rel) } });
    const toks = decode(text, r.data);
    const all = name => toks.filter(([t]) => t === name).map(x => x[1]);
    assert.deepEqual(all('T'), ['typeParameter', 'typeParameter', 'typeParameter']);
    assert.deepEqual(all('RED'), ['enumMember.declaration.static.readonly', 'enumMember.static.readonly']);
    assert.deepEqual(all('MAX'), ['property.declaration.static.readonly', 'property.static.readonly']);
    assert.deepEqual(all('item'), ['property.declaration', 'property']);
    assert.deepEqual(all('Color'), ['enum.declaration', 'enum', 'enum']);
    assert.deepEqual(all('i'), ['parameter.declaration', 'parameter']);
});

test('inlay hints: parameter names for literal arguments', async () => {
    const lines = main.split('\n').length;
    const hints = await c.request('textDocument/inlayHint', {
        textDocument: { uri: c.uri(MAIN) }, range: { start: { line: 0, character: 0 }, end: { line: lines, character: 0 } },
    });
    const shown = hints.map(h => `${main.split('\n')[h.position.line].slice(h.position.character).match(/^[\w.]+/)[0]}=${h.label}`);
    // new Point(1, 2) twice, new Circle(2.0); `p.dist2(q)` and `Util.twice(d)` pass variables.
    assert.deepEqual(shown, ['1=x:', '2=y:', '3=x:', '4=y:', '2.0=r:']);
});

test('local scopes: a block\'s locals are not visible after it', async () => {
    const rel = 'app/src/app/Scopes.sj';
    const text = 'package app;\nclass Scopes {\n    void f(int a) {\n        for (int i = 0; i < 3; i++) { int inner = i; }\n        int after = a;\n        \n    }\n}\n';
    c.open(rel, text);
    const r = await c.request('textDocument/completion', {
        textDocument: { uri: c.uri(rel) }, position: pos(text, '        \n', 8), context: { triggerKind: 1 },
    });
    const vars = (r.items ?? r).filter(i => i.kind === 6).map(i => i.label).sort();
    assert.deepEqual(vars, ['a', 'after']);
});

// ---------------------------------------------------------------------------------------------
// Type and call hierarchy

test('type hierarchy: subtypes and supertypes', async () => {
    const [shape] = await c.request('textDocument/prepareTypeHierarchy', at('Shape s', 1));
    assert.equal(shape.name, 'Shape');
    const subs = await c.request('typeHierarchy/subtypes', { item: shape });
    assert.deepEqual(subs.map(s => s.name), ['Circle']);
    const sups = await c.request('typeHierarchy/supertypes', { item: subs[0] });
    assert.ok(sups.map(s => s.name).includes('Shape'), sups.map(s => s.name).join());
});

test('type hierarchy from inside a type uses that type', async () => {
    const [item] = await c.request('textDocument/prepareTypeHierarchy', at('d =', 0));  // a local, not a type
    assert.equal(item.name, 'Main');
});

test('call hierarchy: incoming calls of a method, grouped by caller', async () => {
    const [item] = await c.request('textDocument/prepareCallHierarchy', at('dist2', 1));
    assert.equal(item.name, 'dist2(Point o)');
    assert.equal(item.detail, 'app.Point');
    const incoming = await c.request('callHierarchy/incomingCalls', { item });
    assert.deepEqual(incoming.map(i => `${i.from.detail}.${i.from.name}`).sort(),
        ['app.Main.main(String[] args)', 'app.PointTest.distIsZero()']);
});

test('call hierarchy: incoming calls of a constructor', async () => {
    const [item] = await c.request('textDocument/prepareCallHierarchy', at('new Point(1', 5));
    assert.equal(item.name, 'Point(int x, int y)');
    const incoming = await c.request('callHierarchy/incomingCalls', { item });
    const main = incoming.find(i => i.from.name.startsWith('main'));
    assert.equal(main.fromRanges.length, 2);  // p and q
    assert.ok(incoming.some(i => i.from.name === 'distIsZero()'));
});

test('call hierarchy: outgoing calls', async () => {
    const [item] = await c.request('textDocument/prepareCallHierarchy', at('main(', 1));
    const out = await c.request('callHierarchy/outgoingCalls', { item });
    const names = out.map(o => o.to.name);
    for (const n of ['Point(int x, int y)', 'dist2(Point o)', 'Circle(double r)', 'twice(int x)', 'area()']) assert.ok(names.includes(n), `${n} in ${names}`);
    assert.equal(out.find(o => o.to.name === 'Point(int x, int y)').fromRanges.length, 2);
});

// ---------------------------------------------------------------------------------------------
// File and folder renames (workspace/willRenameFiles)

/** Ask what a rename would change; returns { 'Main.sj': newText, … } for each edited file. */
async function willRename(from, to) {
    const r = await c.request('workspace/willRenameFiles', { files: [{ oldUri: c.uri(from), newUri: c.uri(to) }] });
    const out = {};
    for (const [uri, edits] of Object.entries(r?.changes ?? {})) {
        const rel = decodeURIComponent(uri).slice(c.uri('x').length - 1);
        // Buffers opened only in memory by earlier tests are not on disk.
        if (fs.existsSync(path.join(root, rel))) out[rel] = applyEdits(fs.readFileSync(path.join(root, rel), 'utf8'), edits);
    }
    return out;
}

test('renaming a file renames its type and every reference', async () => {
    const r = await willRename('app/src/app/Point.sj', 'app/src/app/Pt.sj');
    assert.match(r['app/src/app/Point.sj'], /public class Pt\b/);
    assert.doesNotMatch(r['app/src/app/Point.sj'], /\bPoint\b/);
    assert.match(r['app/src/app/Main.sj'], /Pt p = new Pt\(1, 2\);\n\s+Pt q = new Pt\(3, 4\);/);
    assert.match(r['app/test/PointTest.sj'], /Pt p = new Pt\(1, 1\);/);
    assert.match(r['app/test/PointTest.sj'], /dist2/);
});

test('moving a file to another package updates package, imports and users', async () => {
    const r = await willRename('app/src/app/Circle.sj', 'app/src/app/shapes/Circle.sj');
    const circle = r['app/src/app/Circle.sj'];
    assert.match(circle, /^package app\.shapes;/);
    // Shape stayed behind in `app`: the moved file must import it now.
    assert.match(circle, /\nimport app\.Shape;\n/);
    // Main used Circle as a same-package type.
    assert.match(r['app/src/app/Main.sj'], /import lib\.Util;\nimport app\.shapes\.Circle;\n/);
    assert.equal(r['app/test/PointTest.sj'], undefined);
});

test('moving a folder renames the package for every import', async () => {
    const r = await willRename('lib/src/lib', 'lib/src/util');
    assert.match(r['lib/src/lib/Util.sj'], /^package util;/);
    assert.match(r['app/src/app/Main.sj'], /\nimport util\.Util;\n/);
    assert.doesNotMatch(r['app/src/app/Main.sj'], /import lib\./);
});

test('moving a file rewrites fully qualified names', async () => {
    const rel = 'app/src/app/Qual.sj';
    const text = 'package app;\n\nclass Qual {\n    app.Point p = new app.Point(0, 0);\n    int n = app.Point.ORIGIN_X;\n}\n';
    fs.writeFileSync(path.join(root, rel), text);
    c.open(rel, text);
    const r = await willRename('app/src/app/Point.sj', 'app/src/app/geo/Point.sj');
    assert.match(r[rel], /app\.geo\.Point p = new app\.geo\.Point\(0, 0\);/);
    assert.match(r[rel], /app\.geo\.Point\.ORIGIN_X/);
    assert.match(r['app/src/app/Point.sj'], /^package app\.geo;/);
    fs.unlinkSync(path.join(root, rel));
});

test('renaming a non-SuperJ path changes nothing', async () => {
    const r = await c.request('workspace/willRenameFiles', { files: [{ oldUri: c.uri('app/README.md'), newUri: c.uri('app/README2.md') }] });
    assert.equal(r, null);
});

test('renaming a class renames its constructors once each', async () => {
    const rel = 'app/src/app/Point.sj';
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    const r = await c.request('textDocument/rename', { textDocument: { uri: c.uri(rel) }, position: pos(text, 'class Point', 6), newName: 'Pt' });
    const edits = r.documentChanges.find(d => d.textDocument?.uri === c.uri(rel)).edits;
    const keys = edits.map(e => `${e.range.start.line}:${e.range.start.character}`);
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(applyEdits(text, edits).match(/\bPt\b/g).length, 3);  // class, constructor, parameter type
});

// ---------------------------------------------------------------------------------------------
// Completion extras: override/implement stubs, constructor snippets

async function complete(rel, text, needle, delta = needle.length) {
    const r = await c.request('textDocument/completion', { textDocument: { uri: c.uri(rel) }, position: pos(text, needle, delta), context: { triggerKind: 1 } });
    return r.items ?? r;
}

test('completion in a class body offers stubs for unimplemented methods', async () => {
    const rel = 'app/src/app/Square.sj';
    const text = 'package app;\n\npublic class Square implements Shape {\n    double side;\n\n    ar\n}\n';
    c.open(rel, text);
    const items = await complete(rel, text, '    ar');
    const area = items.find(i => i.label === 'area' && i.textEdit);
    assert.ok(area, 'area stub offered');
    assert.equal(area.labelDetails.description, 'implement Shape');
    assert.equal(area.textEdit.newText, '@Override\npublic double area() {\n\treturn ${0:0.0};\n}');
    assert.deepEqual(area.textEdit.range.start, { line: 5, character: 4 });
    assert.equal(area.insertTextFormat, 2);
});

test('no stubs for methods already overridden, nor inside a method body', async () => {
    const rel = 'app/src/app/Square2.sj';
    const text = 'package app;\n\npublic class Square2 implements Shape {\n    public double area() { return 1.0; }\n    \n    void f() {\n        ar\n    }\n}\n';
    c.open(rel, text);
    const inBody = await complete(rel, text, '    \n', 4);
    assert.ok(!inBody.some(i => i.label === 'area' && i.textEdit), 'area is already implemented');
    const inMethod = await complete(rel, text, '        ar');
    assert.ok(!inMethod.some(i => i.textEdit?.newText?.startsWith('@Override')));
});

test('completion after new offers each constructor as a snippet', async () => {
    const rel = 'app/src/app/News.sj';
    const text = 'package app;\n\nclass News {\n    void f() {\n        Object o = new P\n    }\n}\n';
    c.open(rel, text);
    const items = await complete(rel, text, 'new P');
    const point = items.find(i => i.label === 'Point');
    assert.equal(point.insertText, 'Point(${1:x}, ${2:y})$0');
    assert.equal(point.labelDetails.detail, '(int x, int y)');
    assert.equal(point.kind, 4);  // Constructor
    assert.equal(items.find(i => i.label === 'Circle').insertText, 'Circle(${1:r})$0');
    assert.ok(!items.some(i => i.label === 'Shape'), 'interfaces cannot be constructed');
    // Another package: a default constructor, imported on accept.
    const util = items.find(i => i.label === 'Util');
    assert.equal(util.insertText, 'Util()$0');
    assert.equal(util.additionalTextEdits[0].newText.trim(), 'import lib.Util;');
    assert.ok(items.some(i => i.label === 'int'), 'primitives for arrays');
});

// ---------------------------------------------------------------------------------------------
// Build.sj links

test('Build.sj links dependencies, entry and git repositories', async () => {
    const rel = 'app/Build.sj';
    const orig = fs.readFileSync(path.join(root, rel), 'utf8');
    const text = orig.replace('}\n', '    static final String[] gitDependencies = { "json", "git@github.com:acme/sj-json.git", "v1.2" };\n}\n');
    c.open(rel, text);
    const links = await c.request('textDocument/documentLink', { textDocument: { uri: c.uri(rel) } });
    const shown = links.map(l => {
        const line = text.split('\n')[l.range.start.line];
        return `${line.slice(l.range.start.character, l.range.end.character)} -> ${l.target.replace(c.uri('x').slice(0, -1), '')}`;
    }).sort();
    assert.deepEqual(shown, [
        '../lib -> lib/Build.sj',
        'app.Main -> app/src/app/Main.sj#L6,14',
        'git@github.com:acme/sj-json.git -> https://github.com/acme/sj-json',
        'lib -> lib/Build.sj',
    ]);
    c.change(rel, orig);
});

// ---------------------------------------------------------------------------------------------
// Reference and implementation counts (CodeLens)

test('count lenses: references and implementations, resolved on demand', async () => {
    const rel = 'app/src/app/Shape.sj';
    const lenses = await c.request('textDocument/codeLens', { textDocument: { uri: c.uri(rel) } });
    const counts = lenses.filter(l => !l.command);
    assert.equal(counts.length, 4);  // Shape: references + implementations; area(): the same
    const titles = [];
    for (const l of counts) {
        const r = await c.request('codeLens/resolve', l);
        titles.push(`${r.range.start.line + 1}:${r.command.title}`);
        if (r.command.command) assert.equal(r.command.command, 'superj.showReferences');
    }
    // Shape: Main's `Shape s` and the implements clauses of Circle, plus Square and Square2 that
    // earlier tests opened; area(): Main's s.area(), implemented by Circle and Square2.
    assert.deepEqual(titles, ['4:4 references', '4:3 implementations', '5:1 reference', '5:2 implementations']);
});

// ---------------------------------------------------------------------------------------------
// Folding

test('folding: blocks, imports and comments', async () => {
    const rel = 'app/src/app/Fold.sj';
    const text = [
        'package app;', '', 'import lib.Util;', 'import sj.util.ArrayList;', '', '/*', ' * Header.', ' */',
        'class Fold {', '    // one', '    // two', '    void f() {', '        int x = 1;', '        String s = "{";', '    }',
        '    // region helpers', '    void g() { }', '    // endregion', '}', '',
    ].join('\n');
    c.open(rel, text);
    const r = await c.request('textDocument/foldingRange', { textDocument: { uri: c.uri(rel) } });
    const shown = r.map(f => `${f.kind ?? 'block'} ${f.startLine + 1}-${f.endLine + 1}`).sort();
    assert.deepEqual(shown, ['block 12-14', 'block 9-18', 'comment 10-11', 'comment 6-8', 'imports 3-4', 'region 16-18']);
});

// ---------------------------------------------------------------------------------------------
// Quick fixes that create code (diagnostics as the compiler reports them)

async function quickFixes(rel, text, diag) {
    c.open(rel, text);
    const d = { range: { start: pos(text, diag.at, diag.delta ?? 0), end: pos(text, diag.at, (diag.delta ?? 0) + diag.len) }, message: diag.message, severity: 1, source: 'superj', data: diag.data };
    return c.request('textDocument/codeAction', { textDocument: { uri: c.uri(rel) }, range: d.range, context: { diagnostics: [d], only: ['quickfix'] } });
}

test('quick fix: implement missing methods', async () => {
    const rel = 'app/src/app/Sq.sj';
    const text = 'package app;\n\npublic class Sq implements Shape {\n}\n';
    const acts = await quickFixes(rel, text, { at: 'class Sq', len: 5, message: "class 'Sq' must implement the abstract method 'area'", data: { kind: 'missingMethods', type: 'Sq', name: 'area' } });
    const a = acts.find(x => x.title === "Implement 'area'");
    assert.ok(a, acts.map(x => x.title).join());
    assert.equal(applyEdits(text, a.edit.changes[c.uri(rel)]), 'package app;\n\npublic class Sq implements Shape {\n    @Override\n    public double area() {\n        return 0.0;\n    }\n}\n');
});

test('quick fix: create method from a call, with inferred types', async () => {
    const rel = 'app/src/app/Calls.sj';
    const text = 'package app;\n\nclass Calls {\n    static void run(Point p) {\n        double r = scale(p, 2, "x");\n        log(r > 1.0);\n    }\n}\n';
    const one = await quickFixes(rel, text, { at: 'scale(', len: 5, message: "no method binding for 'scale'", data: { kind: 'unresolvedMethod', name: 'scale' } });
    const a = one.find(x => x.title.startsWith('Create method'));
    assert.equal(a.title, "Create method 'scale(Point p, int arg1, String arg2)'");
    assert.match(applyEdits(text, a.edit.changes[c.uri(rel)]), /\n    }\n\n    private static double scale\(Point p, int arg1, String arg2\) \{\n        return 0\.0;\n    }\n}\n$/);
    const two = await quickFixes(rel, text, { at: 'log(', len: 3, message: "no method binding for 'log'", data: { kind: 'unresolvedMethod', name: 'log' } });
    assert.equal(two.find(x => x.title.startsWith('Create method')).title, "Create method 'log(boolean arg0)'");
    assert.match(applyEdits(text, two.find(x => x.title.startsWith('Create method')).edit.changes[c.uri(rel)]), /private static void log\(boolean arg0\) \{\n    }/);
});

test('quick fix: create method in another class', async () => {
    const rel = 'app/src/app/Calls2.sj';
    const text = 'package app;\n\nclass Calls2 {\n    void run(Point p) {\n        int n = p.norm();\n    }\n}\n';
    const acts = await quickFixes(rel, text, { at: 'norm(', len: 4, message: "cannot find symbol: method 'norm' in 'Point'", data: { kind: 'unresolvedMethod', name: 'norm', owner: 'Point' } });
    const a = acts.find(x => x.title.startsWith('Create method'));
    assert.equal(a.title, "Create method 'norm()' in 'Point'");
    const pointUri = c.uri('app/src/app/Point.sj');
    const point = fs.readFileSync(path.join(root, 'app/src/app/Point.sj'), 'utf8');
    assert.match(applyEdits(point, a.edit.changes[pointUri]), /\n\n    public int norm\(\) \{\n        return 0;\n    }\n}\n$/);
});

test('quick fix: create local variable or field', async () => {
    const rel = 'app/src/app/Vars.sj';
    const text = 'package app;\n\nclass Vars {\n    int k;\n\n    void run() {\n        String s = label;\n    }\n}\n';
    const acts = await quickFixes(rel, text, { at: 'label', len: 5, message: "cannot find symbol: variable 'label'", data: { kind: 'unresolvedVariable', name: 'label' } });
    const local = acts.find(x => x.title === "Create local variable 'label'");
    assert.equal(applyEdits(text, local.edit.changes[c.uri(rel)]), text.replace('        String s = label;', '        String label = null;\n        String s = label;'));
    const field = acts.find(x => x.title === "Create field 'label'");
    assert.equal(applyEdits(text, field.edit.changes[c.uri(rel)]), text.replace('    int k;\n', '    int k;\n    private String label;\n'));
});

test('quick fix: create class with the constructor a new expression needs', async () => {
    const rel = 'app/src/app/Uses.sj';
    const text = 'package app;\n\nclass Uses {\n    void run() {\n        Gadget g = new Gadget(3, "a");\n    }\n}\n';
    const acts = await quickFixes(rel, text, { at: 'Gadget g', len: 6, message: "cannot find class 'Gadget'", data: { kind: 'unresolvedClass', name: 'Gadget' } });
    const a = acts.find(x => x.title === "Create class 'Gadget'");
    const [create, edit] = a.edit.documentChanges;
    assert.equal(create.kind, 'create');
    assert.equal(create.uri, c.uri('app/src/app/Gadget.sj'));
    assert.equal(edit.edits[0].newText, 'package app;\n\npublic class Gadget {\n    public Gadget(int arg0, String arg1) {\n    }\n}\n');
});

// ---------------------------------------------------------------------------------------------
// 1.1.1 regressions

test('references without declarations leave out constructors; with them, include them', async () => {
    const rel = 'app/src/app/Point.sj';
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    const ask = includeDeclaration => c.request('textDocument/references', { textDocument: { uri: c.uri(rel) }, position: pos(text, 'class Point', 6), context: { includeDeclaration } });
    const ctorLine = text.split('\n').findIndex(l => l.includes('public Point(')) ;
    const inPoint = locs => locs.filter(l => l.uri === c.uri(rel)).map(l => l.range.start.line);
    assert.ok(!inPoint(await ask(false)).includes(ctorLine), 'constructor listed as a reference');
    assert.ok(inPoint(await ask(true)).includes(ctorLine), 'constructor missing with declarations');
});

test('quick fixes work for a diagnostic that arrives without its data', async () => {
    // VS Code can drop `data` when diagnostics are republished during the request.
    const rel = 'app/src/app/NoData.sj';
    const text = 'package app;\n\nimport sj.util.ArrayList;\n\nclass NoData {\n    void f(Point p) {\n        int d = p.dst2(p);\n    }\n}\n';
    c.open(rel, text);
    const ask = d => c.request('textDocument/codeAction', { textDocument: { uri: c.uri(rel) }, range: d.range, context: { diagnostics: [d], only: ['quickfix'] } });
    const typo = { range: { start: pos(text, 'dst2'), end: pos(text, 'dst2', 4) }, severity: 1, source: 'superj', message: "cannot find symbol: method 'dst2' in 'Point'" };
    assert.ok((await ask(typo)).some(a => a.title === "Change to 'dist2'"));
    const unused = { range: { start: pos(text, 'import sj'), end: pos(text, 'ArrayList;', 10) }, severity: 4, source: 'superj', code: 'unused-import', message: "Unused import 'sj.util.ArrayList'" };
    assert.ok((await ask(unused)).some(a => a.title === 'Remove unused import'));
});

// ---------------------------------------------------------------------------------------------
// Expected-type ranking

test('completion ranks items of the expected type first', async () => {
    const rel = 'app/src/app/Rank.sj';
    const base = 'package app;\n\nclass Rank {\n    int count;\n    String name;\n    boolean ready;\n\n    int twiceOf(int v) { return v * 2; }\n\n'
        + '    void use(Point p, long big) {\n        int total = 0;\n        String note = "";\n        Circle circle = new Circle(1.0);\n        CARET\n    }\n}\n';
    let opened = false;
    /** The first `n` labels in display order, `*` marking the preselected one. */
    const top = async (code, n = 3) => {
        const text = base.replace('CARET', code);
        if (opened) c.change(rel, text); else { c.open(rel, text); opened = true; }
        const r = await c.request('textDocument/completion', { textDocument: { uri: c.uri(rel) }, position: pos(text, code + '\n    }', code.length), context: { triggerKind: 1 } });
        return (r.items ?? r).sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label)).slice(0, n).map(i => (i.preselect ? '*' : '') + i.label);
    };
    // Declarations: exact type first; the variable being declared is not offered.
    assert.deepEqual(await top('int n = '), ['*total', 'count', 'twiceOf']);
    assert.deepEqual(await top('String s = '), ['*note', 'name', 'identityToString']);  // Object's, after the class's own
    // Widening: an int fits a long, after the longs.
    assert.deepEqual(await top('long l = '), ['*big', 'total', 'count']);
    // Subtypes count as the expected type.
    assert.deepEqual(await top('Shape sh = '), ['*circle', 'null', 'big']);
    assert.deepEqual(await top('Shape sh = new ', 1), ['*Circle'], 'constructors of subtypes');  // then Sq, Square from earlier tests
    // Conditions, arguments, comparisons, members after a dot.
    assert.deepEqual(await top('if (', 1), ['*ready']);
    assert.deepEqual(await top('twiceOf('), ['*total', 'count', 'twiceOf']);
    assert.deepEqual(await top('boolean b = total == '), ['*total', 'count', 'twiceOf']);
    assert.deepEqual(await top('int k = p.', 3), ['*dist2', 'x', 'y']);
    // Nothing expected (a void method's return): the usual order.
    assert.deepEqual(await top('return '), ['big', 'circle', 'note']);
});

test('a declaration\'s own variable is not offered in its initializer, but earlier declarators are', async () => {
    const rel = 'app/src/app/Decl.sj';
    const text = 'package app;\n\nclass Decl {\n    void f() {\n        int a = 1, b = \n    }\n}\n';
    c.open(rel, text);
    const r = await c.request('textDocument/completion', { textDocument: { uri: c.uri(rel) }, position: pos(text, 'b = ', 4), context: { triggerKind: 1 } });
    const vars = (r.items ?? r).filter(i => i.kind === 6).map(i => i.label);
    assert.ok(vars.includes('a'));
    assert.ok(!vars.includes('b'));
});

// ---------------------------------------------------------------------------------------------
// Editor lint: unknown fields, unused declarations

/** Open `text` at `rel` and wait for the server's editor diagnostics with `code`. */
async function lint(rel, text, code) {
    c.open(rel, text);
    await c.waitFor(() => c.diags(rel).some(x => x.code === code) || null, 1500).catch(() => { });
    return c.diags(rel).filter(x => x.code === code);
}
async function fixesFor(rel, d) {
    return c.request('textDocument/codeAction', { textDocument: { uri: c.uri(rel) }, range: d.range, context: { diagnostics: [d], only: ['quickfix'] } });
}

const LINT1 = `package app;

class Base { int inherited; }

class Crate extends Base {
    int counts;
    static int LIMIT;
    static class Inner { }
}

class Lint1 {
    int own;
    void f(Crate m, Crate[] boxes, String s) {
        m.count = 5;
        m.counts = 1;
        m.inherited = 2;
        boxes[0].count = 3;
        Crate.LIMIT = 4;
        Crate.Inner in = null;
        this.own = boxes.length;
        s.whatever = 1;
    }
}
`;

test('an unknown field is warned about only where the receiver type is certain, with fixes', async () => {
    const rel = 'app/src/app/Lint1.sj', text = LINT1;
    const ds = await lint(rel, text, 'unknown-field');
    // m.count and boxes[0].count; not existing, inherited, static, nested, array length, or SDK types.
    assert.deepEqual(ds.map(d => [d.range.start.line, d.message]), [[13, "no field 'count' in 'Crate'"], [16, "no field 'count' in 'Crate'"]]);
    assert.equal(ds[0].severity, 2);
    const fixes = await fixesFor(rel, ds[0]);
    assert.deepEqual(fixes.map(f => f.title), ["Change to 'counts'", "Create field 'count' in 'Crate'"]);
    const created = applyEdits(text, fixes[1].edit.changes[c.uri(rel)]);
    assert.match(created, /static int LIMIT;\n    private int count;\n    static class Inner/);
});

test('the compiler\'s E_NO_FIELD error gets the same fixes', async () => {
    const rel = 'app/src/app/Lint1.sj', text = LINT1;
    const at = pos(text, 'count = 5');
    const d = { range: { start: at, end: { line: at.line, character: at.character + 5 } }, severity: 1, source: 'superj', code: 'E_NO_FIELD', message: "no field 'count' in class 'Crate'" };
    const fixes = await fixesFor(rel, d);
    assert.deepEqual(fixes.map(f => f.title), ["Change to 'counts'", "Create field 'count' in 'Crate'"]);
});

test('unused private members, locals and private-method parameters are greyed out', async () => {
    const rel = 'app/src/app/Lint2.sj';
    const text = `package app;

class Lint2 {
    private int unusedField = 3;
    private int usedField;
    public int publicField;
    private int _ignored;

    private void helper(int used, int spare) {
        int scratch = 1;
        int read = usedField + used;
        System.out.println(read);
        for (String item : new String[0]) { }
        try { } catch (Exception e) { }
        int tag = compute();
    }

    private int compute() { return 1; }
    private int callback(int x) { return 0; }
    public void api(int notChecked) { Runnable r = this::callback; }
}
`;
    const ds = await lint(rel, text, 'unused-declaration');
    const msgs = ds.map(d => d.message).sort();
    assert.deepEqual(msgs, [
        "Local variable 'item' is never used",
        "Local variable 'r' is never used",
        "Local variable 'scratch' is never used",
        "Local variable 'tag' is never used",
        "Parameter 'spare' is never used",
        "Private field 'unusedField' is never used",
        "Private method 'helper(int used, int spare)' is never used",
    ]);
    assert.ok(ds.every(d => d.severity === 4 && d.tags?.[0] === 1));

    const titles = async name => (await fixesFor(rel, ds.find(d => d.message.includes(`'${name}`)))).map(f => f.title);
    const fix = async name => (await fixesFor(rel, ds.find(d => d.message.includes(`'${name}`))))[0];
    // Removable: a constant initializer, a whole method. Not: a call initializer, a loop variable, a parameter.
    assert.deepEqual(await titles('unusedField'), ["Remove field 'unusedField'"]);
    assert.deepEqual(await titles('scratch'), ["Remove variable 'scratch'"]);
    assert.deepEqual(await titles('tag'), []);
    assert.deepEqual(await titles('item'), []);
    assert.deepEqual(await titles('spare'), []);
    const noField = applyEdits(text, (await fix('unusedField')).edit.changes[c.uri(rel)]);
    assert.match(noField, /class Lint2 \{\n    private int usedField;/);
    const noLocal = applyEdits(text, (await fix('scratch')).edit.changes[c.uri(rel)]);
    assert.match(noLocal, /spare\) \{\n        int read =/);
    const noMethod = applyEdits(text, (await fix('helper')).edit.changes[c.uri(rel)]);
    assert.match(noMethod, /private int _ignored;\n\n    private int compute\(\)/);
});

test('package-private members unused anywhere in their package are greyed out', async () => {
    const other = 'app/src/app/PkgUser.sj';
    c.open(other, 'package app;\n\nclass PkgUser {\n    int go() { return PkgOwn.usedElsewhere(); }\n}\n');
    const rel = 'app/src/app/PkgOwn.sj';
    const text = `package app;

class PkgBase { void hook() { } }

class PkgOwn extends PkgBase {
    static int usedElsewhere() { return 1; }
    static int unusedHelper() { return 2; }
    int unusedCount;
    public int publicOne;
    protected int protectedOne;
    void hook() { }
    @Test static void testSomething() { }
    static void main(String[] args) { }
    byte p000, p001;
}

class PkgPad { long pad1; int lhsPaddingField; }
interface PkgApi { void call(); }
`;
    const ds = (await lint(rel, text, 'unused-declaration')).filter(d => d.message.includes('in package'));
    assert.deepEqual(ds.map(d => d.message).sort(), [
        "Field 'lhsPaddingField' is never used in package 'app'",
        "Field 'unusedCount' is never used in package 'app'",
        "Method 'unusedHelper()' is never used in package 'app'",
    ]);
    // Removing the other file's use makes usedElsewhere unused too.
    c.change(other, 'package app;\n\nclass PkgUser { }\n');
    const later = await c.waitFor(() => c.diags(rel).some(d => d.message.includes("'usedElsewhere()'")) || null, 3000);
    assert.ok(later);
});

test('an unknown method on an interface (check, 1.3.12113+) gets Change to, swapped letters included', async () => {
    const rel = 'app/src/app/Iface.sj';
    const text = 'package app;\n\ninterface Area { double area(); }\n\nclass Iface {\n    double f(Area s) { return s.aera(); }\n}\n';
    c.open(rel, text);
    const at = pos(text, 'aera');
    const d = { range: { start: at, end: { line: at.line, character: at.character + 4 } }, severity: 1, source: 'superj', message: "cannot find symbol: method 'aera' in 'Area'" };
    const fixes = await fixesFor(rel, d);
    assert.equal(fixes[0].title, "Change to 'area'");
    assert.ok(fixes[0].isPreferred);
    assert.ok(fixes.some(f => f.title === "Create method 'aera()'"));
});

test('names brought in by import static resolve and complete, named imports first (1.3.12444+)', async () => {
    c.open('app/src/statics/Base.sj', 'package statics;\n\npublic class Base {\n    public static int LIMIT = 10;\n    public static int twice(int x) { return x * 2; }\n}\n');
    c.open('app/src/statics/Consts.sj', 'package statics;\n\npublic class Consts extends Base {\n    public static final int MAX = 99;\n    public static int twice(int x) { return x + x; }\n    public int notStatic;\n}\n');
    c.open('app/src/statics/Hue.sj', 'package statics;\n\npublic enum Hue { RED, GREEN }\n');
    const rel = 'app/src/statics/User.sj';
    const text = 'package statics;\n\nimport static statics.Base.*;\nimport static statics.Consts.MAX;\nimport static statics.Consts.LIMIT;\nimport static statics.Consts.twice;\nimport static statics.Hue.RED;\n\nclass User {\n    int f() {\n        Hue h = RED;\n        return MAX + LIMIT + twice(1) + h.ordinal();\n    }\n}\n';
    c.open(rel, text);
    const where = async (needle, nth = 0) => {
        const d = await c.request('textDocument/definition', { textDocument: { uri: c.uri(rel) }, position: pos(text, needle, 1, nth) });
        return d && `${file(d)}:${d.range.start.line + 1}`;
    };
    assert.equal(await where('MAX', 1), 'Consts.sj:4');
    // Inherited: Consts.LIMIT is Base's.
    assert.equal(await where('LIMIT', 1), 'Base.sj:4');
    // The named import of Consts.twice shadows Base.* 's twice.
    assert.equal(await where('twice(1'), 'Consts.sj:5');
    assert.equal(await where('RED', 1), 'Hue.sj:3');
    const h = await c.request('textDocument/hover', { textDocument: { uri: c.uri(rel) }, position: pos(text, 'MAX +', 1) });
    assert.match(h.contents.value, /static final int MAX/);

    const typed = text.replace('Hue h = RED;', 'Hue h = RED;\n        int q = ;');
    c.change(rel, typed);
    const labels = (await complete(rel, typed, 'int q = ')).map(i => i.label);
    for (const l of ['MAX', 'LIMIT', 'twice', 'RED']) assert.ok(labels.includes(l), l);
    // Only what the imports name: GREEN and the instance field stay out.
    assert.ok(!labels.includes('GREEN') && !labels.includes('notStatic'));
});

test('a pattern binding is in scope after && and in the arms of ?: (1.3.12145+)', async () => {
    const rel = 'app/src/app/Patterns.sj';
    const text = 'package app;\n\nclass Patterns {\n    int f(Object o) {\n        boolean b = o instanceof String t && t.isEmpty();\n        return o instanceof String s ? s.length() : 0;\n    }\n}\n';
    c.open(rel, text);
    for (const [needle, want] of [['t.isEmpty', 'String t'], ['s.length', 'String s']]) {
        const h = await c.request('textDocument/hover', { textDocument: { uri: c.uri(rel) }, position: pos(text, needle) });
        assert.match(h?.contents.value ?? '', new RegExp(want), needle);
    }
});
