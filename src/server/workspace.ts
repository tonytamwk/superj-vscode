// The symbol index: every type declared in the workspace's .sj files, in Build.sj dependency
// sources, and in the SDK stubs ($SJ_HOME/sdk/stubs). Plays the part of the IntelliJ plugin's
// SuperJClassIndex / SuperJMemberIndex / SuperJSdkIndex.

import * as fs from 'fs';
import * as path from 'path';
import { Location, Range } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { URI } from 'vscode-uri';
import { allTypes, FileDecls, MemberDecl, scanFile, stripGenerics, TypeDecl } from '../common/scanner';
import { BUILD_FILE, findBuildRoot, run, Toolchain, walkSources } from '../common/toolchain';

export type Origin = 'workspace' | 'dependency' | 'sdk';

export interface FileEntry {
    /** The document URI, in VS Code's canonical form. */
    uri: string;
    fsPath: string;
    decls: FileDecls;
    origin: Origin;
    text: string;
    /** Offset ↔ position conversion for this text. */
    doc: TextDocument;
}

export interface TypeEntry {
    decl: TypeDecl;
    file: FileEntry;
}

/** The canonical form of a file URI, so the same file always has the same key. */
export function canonicalUri(uri: string): string {
    const u = URI.parse(uri);
    return u.scheme === 'file' ? URI.file(u.fsPath).toString() : u.toString();
}

export function uriToPath(uri: string): string {
    return URI.parse(uri).fsPath;
}

export function pathToUri(p: string): string {
    return URI.file(p).toString();
}

export function isBuildFile(uriOrPath: string): boolean {
    return path.basename(uriOrPath.startsWith('file:') ? uriToPath(uriOrPath) : uriOrPath) === BUILD_FILE;
}

export class SymbolIndex {
    private files = new Map<string, FileEntry>();
    private byName = new Map<string, TypeEntry[]>();
    private byQualified = new Map<string, TypeEntry>();
    /** membersOf results, valid until the index next changes. */
    private memberCache = new Map<string, { member: MemberDecl; owner: TypeEntry }[]>();
    private dirty = true;
    private extraRoots: string[] = [];
    private generation = 0;
    ready: Promise<void> = Promise.resolve();

    constructor(
        private roots: () => string[],
        private toolchain: () => Toolchain,
        private stubsDir: () => string | undefined,
        private openText: (uri: string) => string | undefined,
        private onChange: () => void,
        private log: (msg: string) => void,
    ) { }

    /** Full rebuild: SDK stubs, dependency roots from the last Build.sj sync, then workspace files. */
    rebuild(): Promise<void> {
        const gen = ++this.generation;
        this.ready = (async () => {
            const files = new Map<string, FileEntry>();
            let n = 0;
            const add = async (p: string, origin: Origin) => {
                const uri = pathToUri(p);
                if (files.has(uri)) return;
                try {
                    files.set(uri, makeEntry(uri, p, this.openText(uri) ?? fs.readFileSync(p, 'utf8'), origin));
                } catch { /* unreadable */ }
                // Stay responsive to requests while indexing a large tree.
                if (++n % 200 === 0) await new Promise(r => setImmediate(r));
            };
            for (const root of this.roots()) for (const f of walkSources(root)) await add(f, 'workspace');
            for (const root of this.extraRoots) for (const f of walkSources(root)) await add(f, 'dependency');
            const stubs = this.stubsDir();
            if (stubs) for (const f of walkSources(stubs)) await add(f, 'sdk');
            if (gen !== this.generation) return;  // superseded by a newer rebuild
            this.files = files;
            this.dirty = true;
            this.log(`[index] ${files.size} file(s) indexed`);
            this.onChange();
        })();
        return this.ready;
    }

    setDependencyRoots(roots: string[]) {
        this.extraRoots = roots;
        return this.rebuild();
    }

    /** A document's text changed (open buffer, or on disk). */
    update(uri: string, text: string) {
        uri = canonicalUri(uri);
        if (isBuildFile(uri)) return;
        const prev = this.files.get(uri);
        if (prev && prev.text === text) return;
        this.files.set(uri, makeEntry(uri, uriToPath(uri), text, prev?.origin ?? 'workspace'));
        this.dirty = true;
        this.onChange();
    }

    /** A file changed or appeared on disk. Ignored while the file is open: the buffer wins. */
    updateFromDisk(uri: string) {
        uri = canonicalUri(uri);
        if (isBuildFile(uri) || this.openText(uri) !== undefined) return;
        try { this.update(uri, fs.readFileSync(uriToPath(uri), 'utf8')); } catch { this.remove(uri); }
    }

    remove(uri: string) {
        if (this.files.delete(canonicalUri(uri))) {
            this.dirty = true;
            this.onChange();
        }
    }

    private rehash() {
        if (!this.dirty) return;
        this.byName.clear();
        this.byQualified.clear();
        this.memberCache.clear();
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

    /** Parsed declarations for a document, current with `text` when given. */
    fileFor(uri: string, text?: string): FileEntry | undefined {
        uri = canonicalUri(uri);
        const cur = this.files.get(uri);
        text ??= this.openText(uri);
        if (text === undefined) return cur;
        if (cur && cur.text === text) return cur;
        const e = makeEntry(uri, uriToPath(uri), text, cur?.origin ?? 'workspace');
        if (!isBuildFile(uri)) {
            this.files.set(uri, e);
            this.dirty = true;
        }
        return e;
    }

    allFiles(): FileEntry[] { return [...this.files.values()]; }

    allTypes(): TypeEntry[] {
        this.rehash();
        return [...this.byName.values()].flat();
    }

    /** Project root of a workspace file whose path is under that project's `test/`, by URI. */
    private testRoots = new Map<string, string | null>();

    /** The open folders changed, and with them where the search for a Build.sj ends. */
    forgetProjects() { this.testRoots.clear(); }

    /** The project root when `f` is test code (a suite or `test/support/`), else undefined. */
    testProject(f: FileEntry): string | undefined {
        if (f.origin !== 'workspace') return undefined;
        let r = this.testRoots.get(f.uri);
        if (r === undefined) {
            const p = URI.parse(f.uri).fsPath;
            const root = findBuildRoot(path.dirname(p));
            r = root && p.startsWith(path.join(root, 'test') + path.sep) ? root : null;
            this.testRoots.set(f.uri, r);
        }
        return r ?? undefined;
    }

    /**
     * Types code in \`from\` can use, for completion and Add import: no // UNIT suites (nothing
     * imports one), and test code (\`test/support/\`) only from test code of the same project;
     * \`src/\` is compiled without it.
     */
    visibleTypes(from: FileEntry): TypeEntry[] {
        const here = this.testProject(from);
        return this.allTypes().filter(t => {
            if (t.file.uri === from.uri) return true;
            if (t.file.decls.isUnitSuite) return false;
            const there = this.testProject(t.file);
            return !there || there === here;
        });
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
        this.rehash();
        const key = `${t.file.uri}#${t.decl.qualifiedName}#${t.decl.start}`;
        // Any change to a file marks the index dirty, and rehash() empties the cache.
        const hit = this.memberCache.get(key);
        if (hit) return hit;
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
        this.memberCache.set(key, out);
        return out;
    }

    location(f: FileEntry, offset: number, length = 0): Location {
        return Location.create(f.uri, Range.create(f.doc.positionAt(offset), f.doc.positionAt(offset + length)));
    }

    // -----------------------------------------------------------------------------------------
    // Build.sj sync: dependency source roots via `superj sources --format=json` (#4420).

    async syncBuild(projectRoot: string): Promise<{ ok: boolean; roots: number; error?: string }> {
        const tc = this.toolchain();
        const r = await run(tc, tc.superj, ['sources', '--format=json'], projectRoot, { timeoutMs: 120000 });
        if (r.code !== 0) {
            const error = `superj sources failed in ${projectRoot}:\n${r.stderr || r.stdout}`;
            this.log(`[sync] ${error}`);
            return { ok: false, roots: 0, error };
        }
        const roots = new Set<string>();
        try {
            const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
            collectDependencyRoots(json, projectRoot, roots);
        } catch (e) {
            const error = `could not parse superj sources output: ${e}`;
            this.log(`[sync] ${error}`);
            return { ok: false, roots: 0, error };
        }
        this.log(`[sync] ${projectRoot}: ${roots.size} dependency root(s)`);
        const all = new Set([...this.extraRoots, ...roots]);
        await this.setDependencyRoots([...all]);
        return { ok: true, roots: roots.size };
    }
}

function makeEntry(uri: string, fsPath: string, text: string, origin: Origin): FileEntry {
    return { uri, fsPath, decls: scanFile(text), origin, text, doc: TextDocument.create(uri, 'superj', 0, text) };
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
