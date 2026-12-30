// VS Code integration tests: run inside the extension host by test/vscode/run.mjs. They go
// through VS Code's own commands, so they cover what the stdio tests cannot: the client
// middleware, how VS Code applies workspace edits (file renames, snippets, indentation), and
// command wiring. Tests run in order; the ones that move files come last.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const vscode = require('vscode');

const tests = [];
const test = (name, fn, opts = {}) => tests.push({ name, fn, ...opts });
const sleep = ms => new Promise(r => setTimeout(r, ms));

let hasSuperj = false;
try { execFileSync('superj', ['--version'], { stdio: 'ignore' }); hasSuperj = true; } catch { /* not installed */ }

let hasLldbDap = false;
try { execFileSync('lldb-dap', ['--help'], { stdio: 'ignore' }); hasLldbDap = true; } catch { /* not installed */ }

const root = () => vscode.workspace.workspaceFolders[0].uri.fsPath;
const uri = rel => vscode.Uri.file(path.join(root(), rel));
const read = async rel => (await vscode.workspace.openTextDocument(uri(rel))).getText();

async function open(rel) {
    const doc = await vscode.workspace.openTextDocument(uri(rel));
    const editor = await vscode.window.showTextDocument(doc);
    return { doc, editor };
}

/** Position of `needle` (+delta) in a document. */
function at(doc, needle, delta = 0) {
    const i = doc.getText().indexOf(needle);
    assert.ok(i >= 0, `'${needle}' not found`);
    return doc.positionAt(i + delta);
}

async function waitFor(fn, ms = 15000) {
    const end = Date.now() + ms;
    for (; ;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() > end) throw new Error('timed out waiting');
        await sleep(100);
    }
}

const label = i => typeof i.label === 'string' ? i.label : i.label.label;

/**
 * The quick fix titled `title` for the first diagnostic matching `match`. Retried: a code-action
 * request carries the editor's diagnostics, matched back to the published ones (with their
 * data) by VS Code, and a check republishing them in between loses that match. Users just try
 * the lightbulb again.
 */
async function quickFix(doc, match, title, ms = 15000) {
    let titles = [];
    try {
        return await waitFor(async () => {
            const d = vscode.languages.getDiagnostics(doc.uri).find(match);
            if (!d) return undefined;
            const actions = await vscode.commands.executeCommand('vscode.executeCodeActionProvider', doc.uri, d.range, vscode.CodeActionKind.QuickFix.value);
            titles = actions.map(a => a.title);
            return actions.find(a => a.title === title);
        }, ms);
    } catch {
        assert.fail(`no '${title}' fix; offered: ${titles.join(', ') || 'nothing'}`);
    }
}

// ---------------------------------------------------------------------------------------------

test('the server starts and answers definition and hover', async () => {
    const { doc } = await open('app/src/app/Main.sj');
    const defs = await waitFor(async () => {
        const d = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, at(doc, 'dist2', 1));
        return d.length && d;
    });
    const target = defs[0].targetUri ?? defs[0].uri;
    assert.equal(path.basename(target.fsPath), 'Point.sj');
    const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', doc.uri, at(doc, 'Shape s', 1));
    const text = hovers.flatMap(h => h.contents.map(c => c.value ?? c)).join('\n');
    assert.match(text, /interface app\.Shape/);
    assert.match(text, /Something with an area/);
});

test('semantic tokens and parameter-name hints reach the editor', async () => {
    const { doc } = await open('app/src/app/Main.sj');
    const legend = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokensLegend', doc.uri);
    assert.ok(legend.tokenTypes.includes('parameter'));
    const toks = await vscode.commands.executeCommand('vscode.provideDocumentSemanticTokens', doc.uri);
    assert.ok(toks.data.length / 5 > 20);
    const hints = await vscode.commands.executeCommand('vscode.executeInlayHintProvider', doc.uri, new vscode.Range(0, 0, doc.lineCount, 0));
    const labels = hints.map(h => typeof h.label === 'string' ? h.label : h.label.map(p => p.value).join(''));
    assert.deepEqual(labels, ['x:', 'y:', 'x:', 'y:', 'r:']);
});

test('call and type hierarchy', async () => {
    const { doc } = await open('app/src/app/Main.sj');
    const [item] = await vscode.commands.executeCommand('vscode.prepareCallHierarchy', doc.uri, at(doc, 'dist2', 1));
    const incoming = await vscode.commands.executeCommand('vscode.provideIncomingCalls', item);
    assert.deepEqual(incoming.map(c => c.from.name).sort(), ['distIsZero()', 'main(String[] args)']);
    const [shape] = await vscode.commands.executeCommand('vscode.prepareTypeHierarchy', doc.uri, at(doc, 'Shape s', 1));
    const subs = await vscode.commands.executeCommand('vscode.provideSubtypes', shape);
    assert.deepEqual(subs.map(s => s.name), ['Circle']);
});

test('count lenses resolve to reference and implementation counts', async () => {
    const { doc } = await open('app/src/app/Shape.sj');
    const lenses = await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri, 10);
    const titles = lenses.filter(l => l.command).map(l => `${l.range.start.line + 1}:${l.command.title}`);
    assert.deepEqual(titles, ['4:2 references', '4:1 implementation', '5:1 reference', '5:1 implementation']);
    // The click target converts the server's JSON for the references peek view.
    const refs = lenses.find(l => l.command.command === 'superj.showReferences');
    await vscode.commands.executeCommand(refs.command.command, ...refs.command.arguments);
    await vscode.commands.executeCommand('closeReferenceSearch');
});

test('folding ranges include imports and comments', async () => {
    const { doc } = await open('app/src/app/Main.sj');
    const ranges = await vscode.commands.executeCommand('vscode.executeFoldingRangeProvider', doc.uri);
    const imports = ranges.find(r => r.kind === vscode.FoldingRangeKind.Imports);
    assert.ok(imports, 'imports fold');
    assert.equal(doc.lineAt(imports.start).text, 'import sj.util.ArrayList;');
    assert.ok(ranges.some(r => !r.kind && doc.lineAt(r.start).text.includes('class Main')));
});

test('Build.sj links to its dependency and entry class', async () => {
    const { doc } = await open('app/Build.sj');
    const links = await vscode.commands.executeCommand('vscode.executeLinkProvider', doc.uri);
    const shown = links.map(l => `${doc.getText(l.range)} -> ${path.relative(root(), l.target.fsPath)}${l.target.fragment ? '#' + l.target.fragment : ''}`).sort();
    assert.deepEqual(shown, ['../lib -> lib/Build.sj', 'app.Main -> app/src/app/Main.sj#L6,14', 'lib -> lib/Build.sj']);
});

test('an override stub inserts with the editor\'s indentation', async () => {
    const rel = 'app/src/app/Square.sj';
    fs.writeFileSync(path.join(root(), rel), 'package app;\n\npublic class Square implements Shape {\n    static class Inner extends Square {\n        \n    }\n}\n');
    const { doc, editor } = await open(rel);
    const p = new vscode.Position(4, 8);
    const list = await waitFor(async () => {
        const l = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, p);
        return l.items.some(i => label(i) === 'area' && i.insertText instanceof vscode.SnippetString) && l;
    });
    const item = list.items.find(i => label(i) === 'area' && i.insertText instanceof vscode.SnippetString);
    await editor.insertSnippet(item.insertText, item.range.replacing ?? item.range);
    assert.equal(doc.getText(), 'package app;\n\npublic class Square implements Shape {\n    static class Inner extends Square {\n        @Override\n        public double area() {\n            return 0.0;\n        }\n    }\n}\n');
    await doc.save();
});

test('a constructor completion is a snippet with placeholders', async () => {
    const { doc } = await open('app/src/app/Main.sj');
    const list = await vscode.commands.executeCommand('vscode.executeCompletionItemProvider', doc.uri, at(doc, 'new Circle', 6));
    const point = list.items.find(i => label(i) === 'Point');
    assert.equal(point.insertText.value, 'Point(${1:x}, ${2:y})$0');
});

test('quick fix: remove an unused import', async () => {
    const { doc } = await open('app/src/app/Main.sj');
    const remove = await quickFix(doc, d => d.code === 'unused-import', 'Remove unused import');
    assert.ok(await vscode.workspace.applyEdit(remove.edit));
    assert.doesNotMatch(doc.getText(), /import sj\.util\.ArrayList;/);
    await doc.save();
});

test('quick fix from a compiler error: implement missing methods', async () => {
    const rel = 'app/src/app/Tri.sj';
    fs.writeFileSync(path.join(root(), rel), 'package app;\n\npublic class Tri implements Shape {\n}\n');
    const { doc } = await open(rel);
    await doc.save();
    const fix = await quickFix(doc, d => /must implement the abstract method 'area'/.test(d.message), "Implement 'area'", 60000);
    assert.ok(await vscode.workspace.applyEdit(fix.edit));
    assert.match(doc.getText(), /@Override\n    public double area\(\) \{\n        return 0\.0;\n    }\n}\n$/);
    await doc.save();
    await waitFor(() => !vscode.languages.getDiagnostics(doc.uri).some(d => /must implement/.test(d.message)), 60000);
}, { skip: !hasSuperj && 'superj not on PATH' });

test('a memory warning\'s code links to the manual, which opens in a Markdown preview', async () => {
    // Its own project: the fixture app has errors on purpose, and SuperJ reports no warnings then.
    const rel = 'mem/src/app/Acc.sj';
    fs.mkdirSync(path.join(root(), 'mem/src/app'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'mem/Build.sj'), 'public class Build {\n    static final String name = "mem";\n}\n');
    fs.writeFileSync(path.join(root(), rel), 'package app;\n\nclass Acc {\n    static String join(int n) {\n        String out = "";\n        for (int i = 0; i < n; i++) out = out + i;\n        return out;\n    }\n}\n');
    const { doc } = await open(rel);
    await doc.save();
    const d = await waitFor(() => vscode.languages.getDiagnostics(doc.uri).find(x => x.code?.value === 'W_STRING_CONCAT_LOOP'), 60000);
    assert.equal(d.code.target.toString(true), `${vscode.env.uriScheme}://tonytamwk.superj/explain?code=W_STRING_CONCAT_LOOP`);
    const fix = await quickFix(doc, x => x.code?.value === 'W_STRING_CONCAT_LOOP', "Use a StringBuilder for 'out'");
    assert.ok(await vscode.workspace.applyEdit(fix.edit));
    assert.match(doc.getText(), /StringBuilder out = new StringBuilder\(\);\n.*out\.append\(i\);\n\s+return out\.toString\(\);/);
    await doc.save();
    await vscode.commands.executeCommand('superj.explainCode', 'W_STRING_CONCAT_LOOP');
    const page = await waitFor(() => vscode.workspace.textDocuments.find(t => t.uri.scheme === 'superj-manual'));
    assert.match(page.getText(), /^## W_STRING_CONCAT_LOOP — /);
    fs.rmSync(path.join(root(), 'mem'), { recursive: true });
}, { skip: !hasSuperj && 'superj not on PATH' });

test('Toggle Allocation Hints shows where each allocation goes, and hides them again', async () => {
    const rel = 'alloc/src/app/Loop.sj';
    fs.mkdirSync(path.join(root(), 'alloc/src/app'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'alloc/Build.sj'), 'public class Build {\n    static final String name = "alloc";\n}\n');
    fs.writeFileSync(path.join(root(), rel), 'package app;\n\nclass P { int v; P(int v) { this.v = v; } }\n\nclass Loop {\n    static int sum(int n) {\n        int s = 0;\n        for (int i = 0; i < n; i++) {\n            P p = new P(i);\n            s += p.v;\n        }\n        return s;\n    }\n}\n');
    const { doc } = await open(rel);
    const range = new vscode.Range(0, 0, doc.lineCount, 0);
    const labels = async () => (await vscode.commands.executeCommand('vscode.executeInlayHintProvider', doc.uri, range))
        .map(h => typeof h.label === 'string' ? h.label : h.label.map(p => p.value).join('')).filter(l => /→|✂/.test(l));
    await vscode.commands.executeCommand('superj.toggleAllocations');
    assert.deepEqual(await waitFor(async () => { const l = await labels(); return l.length && l; }, 60000), ['P → stack']);
    await vscode.commands.executeCommand('superj.toggleAllocations');
    assert.deepEqual(await labels(), []);
    fs.rmSync(path.join(root(), 'alloc'), { recursive: true });
}, { skip: !hasSuperj && 'superj not on PATH' });

test('in SuperJ files, suggestions stay closed inside snippet placeholders so Tab moves on', async () => {
    const { doc } = await open('app/src/app/Main.sj');
    const sj = vscode.workspace.getConfiguration('editor', doc).get('suggest.snippetsPreventQuickSuggestions');
    const other = vscode.workspace.getConfiguration('editor', { languageId: 'plaintext' }).get('suggest.snippetsPreventQuickSuggestions');
    assert.equal(sj, true);
    assert.equal(other, false, 'other languages keep VS Code\'s default');
});

// --- Tests below move and rename files ---------------------------------------------------------

/** Debug the active editor's file with no launch config, as F5 does; returns the resolved config. */
async function debugActive() {
    const started = new Promise((resolve, reject) => {
        const sub = vscode.debug.onDidStartDebugSession(s => { sub.dispose(); resolve(s); });
        setTimeout(() => { sub.dispose(); reject(new Error('no debug session started')); }, 60000);
    });
    started.catch(() => { });
    await vscode.commands.executeCommand('workbench.action.debug.start');
    const session = await started;
    await vscode.debug.stopDebugging(session);
    return session.configuration;
}

const noDebugger = !hasSuperj ? 'no SuperJ toolchain' : !hasLldbDap && 'no lldb-dap';

test('F5 ignores a Build.sj above the opened folder', async () => {
    fs.mkdirSync(path.join(root(), 'loose'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'loose/Hello.sj'), 'public class Hello {\n    public static void main(String[] args) {\n        System.out.println("hi");\n    }\n}\n');
    await open('loose/Hello.sj');
    const c = await debugActive();
    assert.equal(c.cwd, path.join(root(), 'loose'));
    assert.equal(path.basename(c.program), 'Hello');
    assert.ok(!fs.existsSync(path.join(root(), '../target')), 'nothing built in the outer project');
}, { skip: noDebugger });

test('F5 uses a parent Build.sj inside the opened folder', async () => {
    fs.mkdirSync(path.join(root(), 'proj/src/deep'), { recursive: true });
    fs.writeFileSync(path.join(root(), 'proj/Build.sj'), 'public class Build {\n    static final String name = "proj";\n    static final String entry = "deep.Hi";\n}\n');
    fs.writeFileSync(path.join(root(), 'proj/src/deep/Hi.sj'), 'package deep;\n\npublic class Hi {\n    public static void main(String[] args) {\n        System.out.println("hi");\n    }\n}\n');
    await open('proj/src/deep/Hi.sj');
    const c = await debugActive();
    assert.equal(c.cwd, path.join(root(), 'proj'));
    assert.equal(c.program, path.join(root(), 'proj/target/debug-g/proj'));
}, { skip: noDebugger });

test('moving a file updates its package and the imports that need it', async () => {
    await open('app/src/app/Main.sj');
    const we = new vscode.WorkspaceEdit();
    we.renameFile(uri('app/src/app/Circle.sj'), uri('app/src/app/shapes/Circle.sj'));
    assert.ok(await vscode.workspace.applyEdit(we));
    const circle = await read('app/src/app/shapes/Circle.sj');
    assert.match(circle, /^package app\.shapes;\n\nimport app\.Shape;\n/);
    assert.match(await read('app/src/app/Main.sj'), /\nimport app\.shapes\.Circle;\n/);
});

test('moving a folder renames the package for its importers', async () => {
    const we = new vscode.WorkspaceEdit();
    we.renameFile(uri('lib/src/lib'), uri('lib/src/util'));
    assert.ok(await vscode.workspace.applyEdit(we));
    assert.match(await read('lib/src/util/Util.sj'), /^package util;/);
    assert.match(await read('app/src/app/Main.sj'), /\nimport util\.Util;\n/);
});

test('Rename Symbol on a class renames its file, constructors and uses', async () => {
    const { doc } = await open('app/src/app/Point.sj');
    const edit = await vscode.commands.executeCommand('vscode.executeDocumentRenameProvider', doc.uri, at(doc, 'class Point', 7), 'Pt');
    assert.ok(await vscode.workspace.applyEdit(edit), 'edit applied');
    assert.ok(fs.existsSync(path.join(root(), 'app/src/app/Pt.sj')));
    const pt = await read('app/src/app/Pt.sj');
    assert.match(pt, /public class Pt \{/);
    assert.match(pt, /public Pt\(int x, int y\)/);
    assert.doesNotMatch(pt, /\bPoint\b/);
    assert.match(await read('app/src/app/Main.sj'), /Pt p = new Pt\(1, 2\);/);
    assert.match(await read('app/test/PointTest.sj'), /Pt p = new Pt\(1, 1\);/);
});

test('renaming a file back renames the class back', async () => {
    const we = new vscode.WorkspaceEdit();
    we.renameFile(uri('app/src/app/Pt.sj'), uri('app/src/app/Point.sj'));
    assert.ok(await vscode.workspace.applyEdit(we));
    assert.match(await read('app/src/app/Point.sj'), /public class Point \{\n[\s\S]*public Point\(int x, int y\)/);
    assert.match(await read('app/src/app/Main.sj'), /Point p = new Point\(1, 2\);/);
});

// ---------------------------------------------------------------------------------------------

exports.run = async function () {
    const out = [];
    for (const t of tests) {
        if (t.skip) { out.push({ name: t.name, skipped: t.skip }); continue; }
        const start = Date.now();
        try {
            await t.fn();
            out.push({ name: t.name, ms: Date.now() - start });
        } catch (e) {
            out.push({ name: t.name, ms: Date.now() - start, error: String(e && e.stack || e) });
        }
    }
    fs.writeFileSync(process.env.SJ_VSCODE_RESULTS, JSON.stringify({ tests: out }, null, 2));
    // Save everything so VS Code closes without prompting.
    await vscode.workspace.saveAll(false);
};
