// Compiler-backed behavior: `superj check` on unsaved edits, where its errors land, and the quick
// fixes for them. Skipped when no SuperJ toolchain is installed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, test } from 'node:test';
import { applyEdits, Client, copyFixtures, HAS_SUPERJ, pos } from './lsp.mjs';

const MAIN = 'app/src/app/Main.sj';
const skip = !HAS_SUPERJ && 'no SuperJ toolchain (superj not on PATH)';
let c, main, root;

before(async () => {
    if (skip) return;
    root = copyFixtures();
    c = new Client(root, { checkOnSave: true, checkOnType: true, checkOnTypeDelay: 100 });
    await c.start();
    main = c.open(MAIN);
});

after(async () => {
    if (skip) return;
    await c.stop();
    fs.rmSync(root, { recursive: true, force: true });
});

/** Edit Main (unsaved) and wait for a compiler diagnostic matching `re`. */
async function editAndWait(text, re) {
    c.change(MAIN, text);
    return c.waitFor(() => c.diags(MAIN).find(d => d.source?.startsWith('superj') && re.test(d.message)), 15000);
}

async function fixes(d) {
    return c.request('textDocument/codeAction', {
        textDocument: { uri: c.uri(MAIN) }, range: d.range, context: { diagnostics: [d], only: ['quickfix'] },
    });
}

test('unsaved edits are checked, and the file on disk is untouched', { skip }, async () => {
    const text = main.replace('int d = p.dist2(q);', 'int d = "oops";');
    const d = await editAndWait(text, /incompatible types/);
    assert.equal(d.severity, 1);
    assert.equal(d.range.start.line, pos(text, '"oops"').line);
    assert.equal(c.read(MAIN), main);
});

test('a path dependency still resolves from the mirror', { skip }, async () => {
    c.change(MAIN, main);
    await c.waitFor(() => !c.diags(MAIN).some(d => d.source?.startsWith('superj') && d.severity === 1), 15000);
});

test('a missing ; is shown where it is missing, with an Insert fix', { skip }, async () => {
    const text = main.replace('int d = p.dist2(q);', 'int d = p.dist2(q)');
    const d = await editAndWait(text, /Expected ';'/);
    assert.equal(d.range.start.line, pos(text, 'p.dist2(q)').line);
    assert.match(d.message, /reported at line/);
    const [fix] = await fixes(d);
    assert.equal(fix.title, "Insert ';'");
    assert.equal(applyEdits(text, fix.edit.changes[c.uri(MAIN)]), main);
});

test('a misspelled method: squiggle on the name, "Change to" fix', { skip }, async () => {
    const text = main.replace('p.dist2(q)', 'p.dist3(q)');
    const d = await editAndWait(text, /method 'dist3'/);
    const p = pos(text, 'dist3');
    assert.deepEqual([d.range.start, d.range.end.character], [p, p.character + 5]);
    const [fix] = await fixes(d);
    assert.equal(fix.title, "Change to 'dist2'");
    assert.equal(applyEdits(text, fix.edit.changes[c.uri(MAIN)]), main);
});

test('a misspelled class: "Change to" fix', { skip }, async () => {
    const text = main.replace('Point q =', 'Pointt q =');
    const d = await editAndWait(text, /cannot find class 'Pointt'/);
    assert.equal(d.range.start.character, pos(text, 'Pointt').character);
    const titles = (await fixes(d)).map(f => f.title);
    assert.ok(titles.includes("Change to 'Point'"), titles.join());
});

test('a misspelled variable: "Change to" fix', { skip }, async () => {
    const text = main.replace('Util.twice(d)', 'Util.twice(dd)');
    const d = await editAndWait(text, /variable 'dd'/);
    const titles = (await fixes(d)).map(f => f.title);
    assert.ok(titles.includes("Change to 'd'"), titles.join());
});

test('an unknown unqualified call offers a static import', { skip }, async () => {
    const text = main.replace('Util.twice(d)', 'twice(d)');
    const d = await editAndWait(text, /no method binding for 'twice'/);
    const titles = (await fixes(d)).map(f => f.title);
    assert.ok(titles.includes("Add static import 'lib.Util.twice'"), titles.join());
});

test('superj/check runs on the files on disk', { skip }, async () => {
    c.change(MAIN, main);
    const r = await c.request('superj/check', { uri: c.uri(MAIN) });
    assert.deepEqual([r.status, r.errors], ['ok', 0]);
});

test('checking unsaved edits never writes to the real files (file moved while open)', { skip }, async () => {
    // A file the mirror has linked moves on disk while its old buffer is still open, as during
    // a rename. Its buffer must go into the mirror only, not through the stale link.
    const rel = 'app/src/app/Moved.sj', moved = 'app/src/app/Moved2.sj';
    const text = 'package app;\n\nclass Moved {\n}\n';
    fs.writeFileSync(`${root}/${rel}`, text);
    c.change(MAIN, main + '\n// one\n');
    await c.waitFor(() => c.diags(MAIN) !== undefined, 15000);
    await new Promise(r => setTimeout(r, 1500));
    fs.renameSync(`${root}/${rel}`, `${root}/${moved}`);
    c.open(rel, text.replace('Moved', 'Moved2'));
    c.change(MAIN, main + '\n// two\n');
    await new Promise(r => setTimeout(r, 2500));
    assert.equal(fs.existsSync(`${root}/${rel}`), false, 'the old path was recreated on disk');
    assert.equal(fs.readFileSync(`${root}/${moved}`, 'utf8'), text, 'the moved file was changed');
    c.change(MAIN, main);
    fs.rmSync(`${root}/${moved}`);
});

test('a memory warning links to the manual and gets the StringBuilder rewrite', { skip }, async () => {
    const text = main.replace(/(public static void main\(String\[\] args\) \{)/, '$1\n        String acc = "";\n        for (int k = 0; k < 3; k++) acc = acc + k;\n        System.out.println(acc);');
    const d = await editAndWait(text, /String-typed variable is assigned from a concatenation inside a loop/);
    assert.equal(d.code, 'W_STRING_CONCAT_LOOP');
    assert.equal(d.codeDescription?.href, 'vscode://tonytamwk.superj/explain?code=W_STRING_CONCAT_LOOP');
    const titles = (await fixes(d)).map(a => a.title);
    assert.ok(titles.includes("Use a StringBuilder for 'acc'"), titles.join(', '));
    assert.ok(titles.includes("Suppress with @NoWarn on 'main()'"), titles.join(', '));
    c.change(MAIN, main);
});
