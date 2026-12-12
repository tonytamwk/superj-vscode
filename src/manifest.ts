// Build.sj support: manifest validation (SuperJManifestValidator / SuperJManifestAnnotator),
// key and capability completion, and the Build.sj sync (SuperJSyncBuildAction, the re-sync
// banner of SuperJSyncNotificationProvider).

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SymbolIndex } from './index';
import { BUILD_FILE, findBuildRoot } from './toolchain';

export const CAPABILITY_NAMES = ['console', 'env', 'exec', 'ffi', 'fs.read', 'fs.write', 'memory.direct', 'net'];

const MANIFEST_KEYS: [string, string, string][] = [
    ['name', 'String', 'package name; the binary is target/<profile>/<name>'],
    ['version', 'String', 'package version'],
    ['spec', 'String', 'language spec version targeted'],
    ['entry', 'String', 'fully-qualified main class'],
    ['dependencies', 'String[]', 'path dependencies: { name, path, … }'],
    ['gitDependencies', 'String[]', 'git dependencies: { name, url, rev, … }'],
    ['workspaceMembers', 'String[]', 'workspace member directories'],
    ['capabilities', 'String[]', 'claim layer: { package, "grants", … } — grants from ' + CAPABILITY_NAMES.join(', ')],
    ['architecture', 'String[]', 'claim layer: { package, "allowed imports", … } — complete or absent'],
    ['features', 'String[]', 'optional features'],
    ['defaultFeatures', 'String[]', 'features enabled by default'],
    ['releaseSimd', 'String', 'release SIMD level: sse2 | avx2 | none'],
    ['releaseOpt', 'int', 'release optimization level'],
    ['releaseTargetCpu', 'String', 'release target CPU'],
    ['releaseBoundsCheck', 'boolean', 'keep bounds checks in release builds'],
    ['nativeSources', 'String[]', 'C sources compiled and linked alongside'],
    ['linkLibs', 'String[]', 'extra libraries to link'],
    ['linkerFlags', 'String[]', 'extra linker flags'],
    ['warnings', 'String[]', 'warnings to enable'],
    ['warningsAsErrors', 'String[]', 'warnings promoted to errors'],
    ['buildScript', 'String', 'build script'],
];

interface StrLit { value: string; start: number; end: number }

/** The string literals of `static final String[] <key> = { … };`, or undefined when absent. */
export function arrayField(text: string, key: string): { items: StrLit[]; keyStart: number; open: number; close: number } | undefined {
    const re = new RegExp(`\\b${key}\\s*=\\s*\\{`, 'g');
    const m = re.exec(stripComments(text));
    if (!m) return undefined;
    const open = m.index + m[0].length - 1;
    let i = open + 1;
    const items: StrLit[] = [];
    while (i < text.length && text[i] !== '}') {
        if (text[i] === '"') {
            let j = i + 1;
            while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
            items.push({ value: text.slice(i + 1, j), start: i, end: j + 1 });
            i = j + 1;
            continue;
        }
        if (text.startsWith('//', i)) { i = text.indexOf('\n', i); if (i < 0) break; continue; }
        if (text.startsWith('/*', i)) { i = text.indexOf('*/', i) + 2; if (i < 2) break; continue; }
        i++;
    }
    return { items, keyStart: m.index, open, close: i };
}

/** Blank out comments (keeping offsets) so commented-out keys are ignored. */
function stripComments(text: string): string {
    return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, s => s.replace(/[^\n]/g, ' '));
}

export function validateManifest(doc: vscode.TextDocument, index: SymbolIndex): vscode.Diagnostic[] {
    const text = doc.getText();
    const out: vscode.Diagnostic[] = [];
    const range = (a: number, b: number) => new vscode.Range(doc.positionAt(a), doc.positionAt(b));
    const add = (a: number, b: number, msg: string, sev = vscode.DiagnosticSeverity.Error) => {
        const d = new vscode.Diagnostic(range(a, b), msg, sev);
        d.source = 'Build.sj';
        out.push(d);
    };
    const root = path.dirname(doc.uri.fsPath);

    // capabilities: (package, grants) pairs
    const caps = arrayField(text, 'capabilities');
    if (caps) {
        if (caps.items.length % 2 === 1) {
            const last = caps.items[caps.items.length - 1];
            add(last.start, last.end, 'capabilities: odd-length array — last key has no grants value (expected key/value pairs)');
        }
        for (let i = 1; i < caps.items.length; i += 2) {
            const g = caps.items[i];
            let off = g.start + 1;
            for (const part of g.value.split(',')) {
                const name = part.trim();
                const at = off + part.indexOf(name);
                if (name && !CAPABILITY_NAMES.includes(name)) {
                    add(at, at + name.length, `Unknown capability '${name}'. Known: ${CAPABILITY_NAMES.join(', ')}.`);
                }
                off += part.length + 1;
            }
        }
        for (let i = 0; i < caps.items.length; i += 2) {
            const k = caps.items[i];
            if (k.value.startsWith('sj.')) add(k.start, k.end, `'${k.value}': the SDK (sj.*) is not granted capabilities; name a project package or dependency.`, vscode.DiagnosticSeverity.Warning);
        }
    }

    // architecture: (package, allowed-imports) pairs; complete or absent
    const arch = arrayField(text, 'architecture');
    if (arch) {
        if (arch.items.length % 2 === 1) {
            const last = arch.items[arch.items.length - 1];
            add(last.start, last.end, 'architecture: odd-length array — last key has no allowed-imports value (expected key/value pairs)');
        }
        const pkgs = projectPackages(root, index);
        const deps = dependencyNames(text);
        const keys = new Set<string>();
        for (let i = 0; i < arch.items.length; i += 2) {
            const k = arch.items[i];
            keys.add(k.value);
            if (pkgs.size && !pkgs.has(k.value)) add(k.start, k.end, `'${k.value}' is not a package of this project.`, vscode.DiagnosticSeverity.Warning);
            const v = arch.items[i + 1];
            if (!v) continue;
            let off = v.start + 1;
            for (const part of v.value.split(',')) {
                const name = part.trim();
                const at = off + part.indexOf(name);
                if (name.startsWith('sj.') || name === 'sj') {
                    add(at, at + name.length, `'${name}': sj.* imports are always permitted and are never listed.`, vscode.DiagnosticSeverity.Warning);
                } else if (name && pkgs.size && !pkgs.has(name) && !deps.has(name)) {
                    add(at, at + name.length, `'${name}' is neither a package of this project nor a dependency.`, vscode.DiagnosticSeverity.Warning);
                }
                off += part.length + 1;
            }
        }
        const missing = [...pkgs].filter(p => !keys.has(p));
        if (missing.length) {
            add(arch.keyStart, arch.keyStart + 'architecture'.length,
                `architecture is complete or absent: no entry for ${missing.map(m => `'${m}'`).join(', ')}.`);
        }
    }

    // dependencies: (name, path) pairs — the path must hold a Build.sj
    const deps = arrayField(text, 'dependencies');
    if (deps && deps.items.length >= 2) {
        for (let i = 1; i < deps.items.length; i += 2) {
            const p = deps.items[i];
            const dir = path.resolve(root, p.value);
            if (!fs.existsSync(path.join(dir, BUILD_FILE))) {
                add(p.start, p.end, `No ${BUILD_FILE} at '${p.value}' (resolved to ${dir}).`, vscode.DiagnosticSeverity.Warning);
            }
        }
    }
    const git = arrayField(text, 'gitDependencies');
    if (git && git.items.length % 3 !== 0) {
        const last = git.items[git.items.length - 1];
        add(last.start, last.end, 'gitDependencies: expected { name, url, rev } triples.');
    }
    return out;
}

function projectPackages(root: string, index: SymbolIndex): Set<string> {
    const src = path.join(root, 'src') + path.sep;
    const s = new Set<string>();
    for (const f of index.allFiles()) {
        if (f.origin === 'workspace' && f.uri.fsPath.startsWith(src) && f.decls.packageName) s.add(f.decls.packageName);
    }
    return s;
}

function dependencyNames(text: string): Set<string> {
    const s = new Set<string>();
    const d = arrayField(text, 'dependencies');
    if (d) for (let i = 0; i < d.items.length; i += 2) s.add(d.items[i].value);
    const g = arrayField(text, 'gitDependencies');
    if (g) for (let i = 0; i < g.items.length; i += 3) s.add(g.items[i].value);
    return s;
}

export function registerManifestSupport(ctx: vscode.ExtensionContext, index: SymbolIndex) {
    const coll = vscode.languages.createDiagnosticCollection('superj-manifest');
    const isManifest = (d: vscode.TextDocument) => path.basename(d.uri.fsPath) === BUILD_FILE;
    const update = (d: vscode.TextDocument) => { if (isManifest(d)) coll.set(d.uri, validateManifest(d, index)); };

    // Re-sync banner: Build.sj changed since the last sync.
    const synced = new Map<string, string>();
    let prompting = false;
    const maybePrompt = async (uri: vscode.Uri) => {
        const root = path.dirname(uri.fsPath);
        let text = '';
        try { text = fs.readFileSync(uri.fsPath, 'utf8'); } catch { return; }
        if (synced.get(root) === text || prompting) return;
        if (!synced.has(root)) { synced.set(root, text); return; }
        prompting = true;
        const c = await vscode.window.showInformationMessage(`${BUILD_FILE} has changed since the last sync.`, `Sync ${BUILD_FILE}`, 'Dismiss');
        prompting = false;
        synced.set(root, text);
        if (c === `Sync ${BUILD_FILE}`) await index.syncBuild(root);
    };

    const watcher = vscode.workspace.createFileSystemWatcher(`**/${BUILD_FILE}`);
    ctx.subscriptions.push(
        coll, watcher,
        watcher.onDidChange(maybePrompt),
        watcher.onDidCreate(maybePrompt),
        vscode.workspace.onDidChangeTextDocument(e => update(e.document)),
        vscode.workspace.onDidOpenTextDocument(update),
        vscode.workspace.onDidCloseTextDocument(d => coll.delete(d.uri)),
        index.onDidChange(() => vscode.workspace.textDocuments.forEach(update)),
        vscode.commands.registerCommand('superj.syncBuild', async () => {
            const active = vscode.window.activeTextEditor?.document.uri.fsPath;
            let root = active ? findBuildRoot(active) : undefined;
            if (!root) {
                const builds = await vscode.workspace.findFiles(`**/${BUILD_FILE}`, '**/target/**', 50);
                if (!builds.length) { void vscode.window.showWarningMessage(`No ${BUILD_FILE} found in this project or any parent directory.`); return; }
                if (builds.length === 1) root = path.dirname(builds[0].fsPath);
                else {
                    const pick = await vscode.window.showQuickPick(builds.map(b => ({ label: vscode.workspace.asRelativePath(b), root: path.dirname(b.fsPath) })), { placeHolder: `Which ${BUILD_FILE}?` });
                    root = pick?.root;
                }
            }
            if (!root) return;
            const ok = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Syncing ${BUILD_FILE}` }, () => index.syncBuild(root!));
            try { synced.set(root, fs.readFileSync(path.join(root, BUILD_FILE), 'utf8')); } catch { /* ignore */ }
            if (ok) void vscode.window.setStatusBarMessage(`SuperJ: synced ${BUILD_FILE}`, 4000);
        }),
        vscode.languages.registerCompletionItemProvider({ language: 'superj', pattern: `**/${BUILD_FILE}` }, {
            provideCompletionItems(doc, pos) {
                const text = doc.getText();
                const offset = doc.offsetAt(pos);
                const line = doc.lineAt(pos.line).text.slice(0, pos.character);
                const caps = arrayField(text, 'capabilities');
                if (caps && offset > caps.open && offset <= caps.close) {
                    // Only inside a grants string (odd index), which is the one after a key.
                    const inStr = caps.items.findIndex(s => offset > s.start && offset < s.end);
                    if (inStr % 2 === 1 || (inStr < 0 && /"[^"]*$/.test(line))) {
                        return CAPABILITY_NAMES.map(c => new vscode.CompletionItem(c, vscode.CompletionItemKind.EnumMember));
                    }
                }
                if (/^\s*(static\s+final\s+[\w\[\]]+\s+)?\w*$/.test(line)) {
                    return MANIFEST_KEYS.map(([k, t, doc]) => {
                        const c = new vscode.CompletionItem({ label: k, description: t }, vscode.CompletionItemKind.Property);
                        c.documentation = doc;
                        const value = t === 'String[]' ? '{ $0 }' : t === 'String' ? '"$0"' : '$0';
                        c.insertText = /static\s+final/.test(line) ? new vscode.SnippetString(`${k} = ${value};`) :
                            new vscode.SnippetString(`static final ${t} ${k} = ${value};`);
                        return c;
                    });
                }
                return undefined;
            },
        }, '"', ','),
    );
    vscode.workspace.textDocuments.forEach(update);
    // Remember the current contents so only later edits raise the banner.
    void vscode.workspace.findFiles(`**/${BUILD_FILE}`, '**/target/**', 50).then(bs => bs.forEach(b => {
        try { synced.set(path.dirname(b.fsPath), fs.readFileSync(b.fsPath, 'utf8')); } catch { /* ignore */ }
    }));
}
