// Memory-warning fixes (@NoWarn, String accumulator → StringBuilder) and diagnostic-code
// explanations from the manual. No toolchain needed: diagnostics are given as superj check
// would publish them, and SJ_HOME is a stand-in with only a manual.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { applyEdits, Client, pos } from './lsp.mjs';

const MANUAL = `# Diagnostics

### W_STRING_CONCAT_LOOP — a String accumulator assigned in a loop (default-on)

Reuse one StringBuilder. See [the gotchas](#related-pages).

---

## Every other code, one line each

- **\`E_DUP_CLASS\`**: two classes with the same name.
  e.g. \`examples/dup.sj\`
- **\`E_STATIC_CALL_INSTANCE\`** / **\`E_STATIC_READ_INSTANCE\`** /
  **\`E_STATIC_WRITE_INSTANCE\`**: an instance member used from a static method.
`;

let c, root, home;

before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'superj-mem-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'superj-home-'));
    fs.mkdirSync(path.join(home, 'manual'));
    fs.writeFileSync(path.join(home, 'manual', 'diagnostics.md'), MANUAL);
    fs.writeFileSync(path.join(root, 'Build.sj'), 'public class Build {\n    static final String name = "mem";\n    static final String version = "0.1.0";\n    static final String spec = "1.0";\n}\n');
    fs.mkdirSync(path.join(root, 'src', 'app'), { recursive: true });
    c = new Client(root, { checkOnSave: false, checkOnType: false, sjHome: home, superjPath: '/nonexistent/superj' });
    await c.start();
});

after(async () => {
    await c.stop();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
});

/** Quick fixes for a compiler warning `code` at `needle` in a new file `rel` holding `text`. */
async function fixes(rel, text, needle, code, message = 'a warning') {
    c.open(rel, text);
    const at = pos(text, needle);
    const d = { range: { start: at, end: { line: at.line, character: at.character + 1 } }, severity: 2, source: 'superj', code, message };
    return c.request('textDocument/codeAction', { textDocument: { uri: c.uri(rel) }, range: d.range, context: { diagnostics: [d], only: ['quickfix'] } });
}
const apply = (rel, text, a) => applyEdits(text, a.edit.changes[c.uri(rel)]);

test('a String accumulator in a loop becomes a StringBuilder, reads after the loop call toString()', async () => {
    const rel = 'src/app/Join.sj';
    const text = 'package app;\n\nclass Join {\n    static String join(int n) {\n        String out = "";\n        for (int i = 0; i < n; i++) {\n            out = out + i + ",";\n        }\n        return out;\n    }\n}\n';
    const acts = await fixes(rel, text, '+ ","', 'W_STRING_CONCAT_LOOP');
    const a = acts.find(x => x.title === "Use a StringBuilder for 'out'");
    assert.ok(a?.isPreferred);
    assert.equal(apply(rel, text, a), text
        .replace('String out = "";', 'StringBuilder out = new StringBuilder();')
        .replace('out = out + i + ",";', 'out.append(i).append(",");')
        .replace('return out;', 'return out.toString();'));
});

test('+= appends a sum as one value, and a String-led chain term by term', async () => {
    const rel = 'src/app/Plus.sj';
    const text = 'package app;\n\nclass Plus {\n    static String f(int n) {\n        String out = "[";\n        for (int i = 0; i < n; i++) out += i + 1;\n        String s = "";\n        while (n-- > 0) {\n            s += "x" + n;\n        }\n        return out + "]" + s;\n    }\n}\n';
    const first = (await fixes(rel, text, '+= i', 'W_STRING_CONCAT_LOOP')).find(x => x.title.startsWith('Use a StringBuilder'));
    assert.equal(first.title, "Use a StringBuilder for 'out'");
    assert.equal(apply(rel, text, first), text
        .replace('String out = "[";', 'StringBuilder out = new StringBuilder("[");')
        .replace('out += i + 1;', 'out.append(i + 1);')
        .replace('return out + "]"', 'return out.toString() + "]"'));
    const second = (await fixes(rel, text, '+= "x"', 'W_STRING_CONCAT_LOOP')).find(x => x.title.startsWith('Use a StringBuilder'));
    assert.equal(apply(rel, text, second), text
        .replace('String s = "";', 'StringBuilder s = new StringBuilder();')
        .replace('s += "x" + n;', 's.append("x").append(n);')
        .replace('+ s;', '+ s.toString();'));
});

test('no rewrite where the String is read inside the loop or reassigned after it; @NoWarn still offered', async () => {
    const rel = 'src/app/Keep.sj';
    const text = 'package app;\n\nclass Keep {\n    // Joins.\n    @Override\n    public static String f(int n) {\n        String out = "";\n        for (int i = 0; i < n; i++) {\n            out = out + i;\n            if (out.length() > 9) break;\n        }\n        String t = "";\n        for (int i = 0; i < n; i++) t = t + i;\n        t = "";\n        return out + t;\n    }\n}\n';
    const a1 = await fixes(rel, text, '+ i;', 'W_STRING_CONCAT_LOOP');
    assert.deepEqual(a1.map(x => x.title), ["Suppress with @NoWarn on 'f()'"]);
    assert.equal(apply(rel, text, a1[0]), text.replace('    @Override\n', '    @NoWarn\n    @Override\n'));
    const a2 = await fixes(rel, text, 't + i', 'W_STRING_CONCAT_LOOP');
    assert.ok(!a2.some(x => x.title.startsWith('Use a StringBuilder')));
});

test('@NoWarn only for warnings it silences, and not twice', async () => {
    const rel = 'src/app/Raw.sj';
    const text = 'package app;\n\nclass Raw {\n    static int[] acc = new int[4];\n    @NoWarn\n    static void g(int n) { for (int i = 0; i < n; i++) acc[i & 3] = i; }\n    static void h(int n) { for (int i = 0; i < n; i++) acc[i & 3] = i; }\n}\n';
    assert.deepEqual((await fixes(rel, text, 'acc[i & 3] = i; }\n    static void h', 'W_STATIC_SCRATCH_IN_LOOP')).map(x => x.title), []);
    assert.deepEqual((await fixes(rel, text, 'acc[i & 3] = i; }\n}', 'W_STATIC_SCRATCH_IN_LOOP')).map(x => x.title), ["Suppress with @NoWarn on 'h()'"]);
    assert.deepEqual((await fixes(rel, text, 'acc[i & 3] = i; }\n}', 'W_RAW_TYPE')).map(x => x.title), []);
    // A code it does not list, whose message says @NoWarn works.
    assert.equal((await fixes(rel, text, 'acc[i & 3] = i; }\n}', 'W_SOMETHING_NEW', 'Leaks. Suppress with @NoWarn if intended.')).length, 1);
});

test('the manual\'s entry for a code: sections, one-line entries, codes sharing one', async () => {
    const s = await c.request('superj/explainCode', { code: 'W_STRING_CONCAT_LOOP' });
    assert.match(s, /^## W_STRING_CONCAT_LOOP — a String accumulator/);
    assert.match(s, /Reuse one StringBuilder/);
    // In-page links go to the full manual.
    assert.match(s, /\(file:\/\/[^)]*diagnostics\.md#related-pages\)/);
    assert.doesNotMatch(s, /Every other code/);
    assert.match(await c.request('superj/explainCode', { code: 'E_DUP_CLASS' }), /two classes with the same name\. e\.g\./);
    assert.match(await c.request('superj/explainCode', { code: 'E_STATIC_WRITE_INSTANCE' }), /instance member used from a static method/);
    assert.equal(await c.request('superj/explainCode', { code: 'E_NOT_THERE' }), null);
});
