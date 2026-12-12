// The symbol index: every type declared in the workspace's .sj files, in Build.sj dependency
// sources, and in the SDK stubs ($SJ_HOME/sdk/stubs). Plays the part of the IntelliJ plugin's
// SuperJClassIndex / SuperJMemberIndex / SuperJSdkIndex.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { allTypes, FileDecls, LineMap, MemberDecl, scanFile, stripGenerics, TypeDecl } from './scanner';
import { output, resolveToolchain, run, sdkStubsDir } from './toolchain';

export type Origin = 'workspace' | 'dependency' | 'sdk';

export interface FileEntry {
    uri: vscode.Uri;
    decls: FileDecls;
    lines: LineMap;
    origin: Origin;
    text: string;
}

export interface TypeEntry {
    decl: TypeDecl;
    file: FileEntry;
}

const EXCLUDE = '{**/target/**,**/node_modules/**,**/.git/**}';

export class SymbolIndex implements vscode.Disposable {
    private files = new Map<string, FileEntry>();
    private byName = new Map<string, TypeEntry[]>();
    private byQualified = new Map<string, TypeEntry>();
    private dirty = true;
    private disposables: vscode.Disposable[] = [];
    private extraRoots: string[] = [];
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChange = this.changed.event;
    ready: Promise<void> = Promise.resolve();

    constructor() {
        const watcher = vscode.workspace.createFileSystemWatcher('**/*.sj');
        this.disposables.push(
            watcher,
            watcher.onDidCreate(u => { if (!isBuildFile(u)) this.indexPath(u, 'workspace'); }),
            watcher.onDidChange(u => { if (!isBuildFile(u) && !this.isOpen(u)) this.indexPath(u, 'workspace'); }),
            watcher.onDidDelete(u => this.remove(u)),
            vscode.workspace.onDidChangeTextDocument(e => {
                if (isIndexable(e.document)) this.update(e.document);
            }),
            vscode.workspace.onDidOpenTextDocument(d => { if (isIndexable(d)) this.update(d); }),
            this.changed,
        );
    }

    dispose() { this.disposables.forEach(d => d.dispose()); }

    private isOpen(u: vscode.Uri) {
        return vscode.workspace.textDocuments.some(d => d.uri.toString() === u.toString() && d.isDirty);
    }

    /** Full rebuild: workspace files, SDK stubs, and dependency roots from the last Build.sj sync. */
    rebuild(): Promise<void> {
        this.ready = (async () => {
            this.files.clear();
            const stubs = sdkStubsDir();
            if (stubs) for (const f of walk(stubs)) this.indexFile(vscode.Uri.file(f), fs.readFileSync(f, 'utf8'), 'sdk');
            for (const root of this.extraRoots) {
                for (const f of walk(root)) {
                    const u = vscode.Uri.file(f);
                    if (!this.files.has(u.toString())) this.indexFile(u, fs.readFileSync(f, 'utf8'), 'dependency');
                }
            }
            const uris = await vscode.workspace.findFiles('**/*.sj', EXCLUDE, 20000);
            for (const u of uris) {
                if (path.basename(u.fsPath) === 'Build.sj') continue;
                try {
                    this.indexFile(u, fs.readFileSync(u.fsPath, 'utf8'), 'workspace');
                } catch { /* unreadable */ }
            }
            for (const d of vscode.workspace.textDocuments) if (isIndexable(d)) this.indexFile(d.uri, d.getText(), 'workspace');
            this.dirty = true;
            this.changed.fire();
        })();
        return this.ready;
    }

    setDependencyRoots(roots: string[]) {
        this.extraRoots = roots;
        return this.rebuild();
    }

    update(doc: vscode.TextDocument) {
        const prev = this.files.get(doc.uri.toString());
        this.indexFile(doc.uri, doc.getText(), prev?.origin ?? 'workspace');
        this.dirty = true;
        this.changed.fire();
    }

    private indexPath(u: vscode.Uri, origin: Origin) {
        try {
            this.indexFile(u, fs.readFileSync(u.fsPath, 'utf8'), origin);
            this.dirty = true;
            this.changed.fire();
        } catch { /* gone */ }
    }

    private remove(u: vscode.Uri) {
        this.files.delete(u.toString());
        this.dirty = true;
        this.changed.fire();
    }

    private indexFile(uri: vscode.Uri, text: string, origin: Origin): FileEntry {
        const decls = scanFile(text);
        const e: FileEntry = { uri, decls, lines: new LineMap(text), origin, text };
        this.files.set(uri.toString(), e);
        this.dirty = true;
        return e;
    }

    private rehash() {
        if (!this.dirty) return;
        this.byName.clear();
        this.byQualified.clear();
        // Workspace first so its declarations win over same-named SDK stubs.
        const order: Origin[] = ['workspace', 'dependency', 'sdk'];
        for (const o of order) {
            for (const f of this.files.values()) {
                if (f.origin !== o) continue;
                for (const t of allTypes(f.decls)) {
                    const e = { decl: t, file: f };
                    const list = this.byName.get(t.name) ?? [];
                    list.push(e);
                    this.byName.set(t.name, list);
                    if (!this.byQualified.has(t.qualifiedName)) this.byQualified.set(t.qualifiedName, e);
                }
            }
        }
        this.dirty = false;
    }

    /** Parsed declarations for a document, always current with the buffer. */
    fileFor(doc: vscode.TextDocument): FileEntry {
        const cur = this.files.get(doc.uri.toString());
        if (cur && cur.text === doc.getText()) return cur;
        const prevOrigin = cur?.origin ?? 'workspace';
        const e = this.indexFile(doc.uri, doc.getText(), prevOrigin);
        return e;
    }

    allFiles(): FileEntry[] { return [...this.files.values()]; }

    allTypes(): TypeEntry[] {
        this.rehash();
        return [...this.byName.values()].flat();
    }

    packages(): string[] {
        const s = new Set<string>();
        for (const f of this.files.values()) if (f.decls.packageName) s.add(f.decls.packageName);
        return [...s].sort();
    }

    byQualifiedName(q: string): TypeEntry | undefined {
        this.rehash();
        return this.byQualified.get(q);
    }

    /**
     * Resolve a simple or qualified type name as seen from `file`: nested types of the current
     * type, same package, single-type imports, wildcard imports, sj.lang, then any match.
     */
    resolveType(name: string, file?: FileDecls, from?: TypeDecl): TypeEntry | undefined {
        this.rehash();
        name = stripGenerics(name).replace(/(\[[^\]]*\])+$/, '');
        if (!name) return undefined;
        if (name.includes('.')) {
            const q = this.byQualified.get(name);
            if (q) return q;
            // Outer.Inner written relative to the file
            const [head, ...rest] = name.split('.');
            const h = this.resolveType(head, file, from);
            if (h) return this.byQualified.get([h.decl.qualifiedName, ...rest].join('.'));
            return undefined;
        }
        for (let t = from; t; t = t.outer) {
            const inner = t.types.find(x => x.name === name);
            if (inner) return this.byQualified.get(inner.qualifiedName);
            if (t.name === name) return this.byQualified.get(t.qualifiedName);
        }
        const candidates = this.byName.get(name);
        if (!candidates?.length) return undefined;
        if (file) {
            const imp = file.imports.find(i => !i.isWildcard && !i.isStatic && i.name.endsWith('.' + name));
            if (imp) { const q = this.byQualified.get(imp.name); if (q) return q; }
            const pkg = file.packageName;
            const same = candidates.find(c => c.file.decls.packageName === pkg && !c.decl.outer);
            if (same) return same;
            for (const w of file.imports.filter(i => i.isWildcard)) {
                const q = this.byQualified.get(`${w.name}.${name}`);
                if (q) return q;
            }
        }
        return this.byQualified.get(`sj.lang.${name}`) ?? candidates[0];
    }

    /** Supertypes, nearest first (no cycles). */
    supertypes(t: TypeEntry): TypeEntry[] {
        const out: TypeEntry[] = [];
        const seen = new Set<string>([t.decl.qualifiedName]);
        const queue = [t];
        while (queue.length) {
            const cur = queue.shift()!;
            for (const s of [...cur.decl.extendsTypes, ...cur.decl.implementsTypes]) {
                const r = this.resolveType(s, cur.file.decls, cur.decl.outer);
                if (r && !seen.has(r.decl.qualifiedName)) {
                    seen.add(r.decl.qualifiedName);
                    out.push(r);
                    queue.push(r);
                }
            }
        }
        if (t.decl.kind === 'class' && !seen.has('sj.lang.Object')) {
            const obj = this.byQualified.get('sj.lang.Object');
            if (obj) out.push(obj);
        }
        return out;
    }

    /** Members of a type including inherited ones (own declarations shadow inherited). */
    membersOf(t: TypeEntry): { member: MemberDecl; owner: TypeEntry }[] {
        const out: { member: MemberDecl; owner: TypeEntry }[] = [];
        const seen = new Set<string>();
        for (const owner of [t, ...this.supertypes(t)]) {
            for (const m of owner.decl.members) {
                const key = m.kind === 'field' || m.kind === 'enumConstant' ? `f:${m.name}` : `m:${m.name}(${m.params})`;
                if (seen.has(key)) continue;
                seen.add(key);
                out.push({ member: m, owner });
            }
        }
        return out;
    }

    location(f: FileEntry, offset: number, length = 0): vscode.Location {
        const a = f.lines.position(offset), b = f.lines.position(offset + length);
        return new vscode.Location(f.uri, new vscode.Range(a.line, a.character, b.line, b.character));
    }

    // -----------------------------------------------------------------------------------------
    // Build.sj sync: dependency source roots via `superj sources --format=json` (#4420).

    async syncBuild(projectRoot: string, quiet = false): Promise<boolean> {
        const tc = resolveToolchain();
        const r = await run(tc.superj, ['sources', '--format=json'], projectRoot, { timeoutMs: 120000 });
        if (r.code !== 0) {
            output.appendLine(`[sync] superj sources failed in ${projectRoot}:\n${r.stderr || r.stdout}`);
            if (!quiet) vscode.window.showErrorMessage('SuperJ: Sync Build.sj failed. See the SuperJ output for details.', 'Show Output')
                .then(c => { if (c) output.show(); });
            return false;
        }
        const roots = new Set<string>();
        try {
            const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
            collectDependencyRoots(json, projectRoot, roots);
        } catch (e) {
            output.appendLine(`[sync] could not parse superj sources output: ${e}`);
            return false;
        }
        output.appendLine(`[sync] ${projectRoot}: ${roots.size} dependency root(s)`);
        const all = new Set([...this.extraRoots, ...roots]);
        await this.setDependencyRoots([...all]);
        return true;
    }
}

/** Dependency directories from `superj sources --format=json`, skipping the project itself and the SDK. */
function collectDependencyRoots(json: unknown, projectRoot: string, roots: Set<string>) {
    const visit = (v: unknown, key: string) => {
        if (typeof v === 'string') {
            if (key === 'sdkDir') return;
            if (v.endsWith('.sj') && path.isAbsolute(v) && !v.startsWith(projectRoot + path.sep)) roots.add(path.dirname(v));
            else if ((key === 'root' || key === 'path' || key === 'dir') && path.isAbsolute(v) && v !== projectRoot && fs.existsSync(v)) roots.add(v);
        } else if (Array.isArray(v)) {
            v.forEach(x => visit(x, key));
        } else if (v && typeof v === 'object') {
            for (const [k, x] of Object.entries(v)) visit(x, k);
        }
    };
    if (json && typeof json === 'object') {
        const deps = (json as Record<string, unknown>).dependencies;
        if (deps) visit(deps, 'dependencies');
    }
}

function isBuildFile(u: vscode.Uri) {
    return path.basename(u.fsPath) === 'Build.sj';
}

function isIndexable(d: vscode.TextDocument) {
    return d.languageId === 'superj' && !isBuildFile(d.uri);
}

function* walk(dir: string, depth = 0): Generator<string> {
    if (depth > 12) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
        if (e.name === 'target' || e.name === '.git' || e.name === 'node_modules') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) yield* walk(p, depth + 1);
        else if (e.isFile() && e.name.endsWith('.sj') && e.name !== 'Build.sj') yield p;
    }
}
