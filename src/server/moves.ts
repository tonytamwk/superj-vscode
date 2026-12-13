// Edits for renaming or moving .sj files and folders (workspace/willRenameFiles), applied before
// the move happens. SuperJ ties packages to paths (`src/a/b/X.sj` ⇒ `package a.b;`) and expects
// a top-level public type in `Name.sj`, so a move may change:
//   - the moved file's `package` line, and the type named after the file when the name changes;
//   - imports and fully qualified names of moved types elsewhere (wildcards too, when a whole
//     package moves);
//   - imports that the move now needs: users that relied on sharing the old package, and the
//     moved file's own uses of types it left behind.

import * as fs from 'fs';
import * as path from 'path';
import { FileRename, TextEdit, WorkspaceEdit } from 'vscode-languageserver';
import { allTypes, Token, tokenize, TypeDecl } from '../common/scanner';
import { findBuildRoot } from '../common/toolchain';
import { Features, importInsertPosition } from './features';
import { FileEntry, SymbolIndex, TypeEntry, uriToPath } from './workspace';

/** The package a source at `fsPath` belongs in, or undefined outside a project's `src/`. */
export function packageForPath(fsPath: string): string | undefined {
    const root = findBuildRoot(path.dirname(fsPath));
    if (!root) return undefined;
    const rel = path.relative(path.join(root, 'src'), path.dirname(fsPath));
    if (rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
    return rel ? rel.split(path.sep).join('.') : '';
}

interface MovedFile { file: FileEntry; oldPkg: string; newPkg: string; oldBase: string; newBase: string }
interface MovedType { entry: TypeEntry; oldQ: string; newQ: string; newName: string; newPkg: string }

function isDir(p: string): boolean {
    try { return fs.statSync(p).isDirectory(); } catch { return !p.endsWith('.sj'); }
}

export class FileMoves {
    constructor(private index: SymbolIndex, private features: Features) { }

    willRename(renames: FileRename[]): WorkspaceEdit | null {
        const moved = this.expand(renames);
        if (!moved.length) return null;
        const movedUris = new Set(moved.map(m => m.file.uri));
        const types = this.movedTypes(moved);
        const byQ = new Map(types.map(t => [t.oldQ, t]));
        // Packages that move as a whole (every file in them moves to the same new package).
        const wholePkgs = new Map<string, string>();
        for (const m of moved) {
            if (m.oldPkg === m.newPkg) continue;
            const all = this.index.allFiles().filter(f => f.origin === 'workspace' && f.decls.packageName === m.oldPkg);
            if (all.every(f => moved.some(x => x.file === f && x.newPkg === m.newPkg))) wholePkgs.set(m.oldPkg, m.newPkg);
        }

        const edits = new Map<string, TextEdit[]>();
        const add = (f: FileEntry, e: TextEdit) => { const l = edits.get(f.uri) ?? []; l.push(e); edits.set(f.uri, l); };
        const range = (f: FileEntry, a: number, b: number) => ({ start: f.doc.positionAt(a), end: f.doc.positionAt(b) });
        /** Imports each file will end up with, to decide whether one must be added. */
        const finalImports = new Map<string, { names: Set<string>; wild: Set<string> }>();
        const pkgAfter = (f: FileEntry) => moved.find(m => m.file === f)?.newPkg ?? f.decls.packageName;

        // 1. Package declarations of moved files.
        for (const m of moved) {
            if (m.oldPkg === m.newPkg) continue;
            const pd = /^(\s*package\s+)([\w.\s]+?)(\s*;[^\n]*\n?)/m.exec(m.file.text);
            if (pd) {
                const a = pd.index + pd[1].length;
                if (m.newPkg) add(m.file, TextEdit.replace(range(m.file, a, a + pd[2].length), m.newPkg));
                else add(m.file, TextEdit.del(range(m.file, pd.index, pd.index + pd[0].length)));
            } else if (m.newPkg) {
                add(m.file, TextEdit.insert(m.file.doc.positionAt(0), `package ${m.newPkg};\n\n`));
            }
        }

        // 2. Imports and qualified names, everywhere.
        const workspace = this.index.allFiles().filter(f => f.origin === 'workspace');
        for (const f of workspace) {
            const names = new Set<string>(), wild = new Set<string>();
            for (const imp of f.decls.imports) {
                let name = imp.name;
                if (imp.isWildcard && wholePkgs.has(name)) name = wholePkgs.get(name)!;
                else if (imp.isWildcard) {
                    // `import old.pkg.Outer.*` of a moved type.
                    const t = byQ.get(name);
                    if (t) name = t.newQ;
                } else {
                    for (const t of types) {
                        if (name === t.oldQ || name.startsWith(t.oldQ + '.')) { name = t.newQ + name.slice(t.oldQ.length); break; }
                    }
                }
                (imp.isWildcard ? wild : names).add(name);
                // The import's range is its dotted name (with any `.*`).
                if (name !== imp.name) add(f, TextEdit.replace(range(f, imp.start, imp.end), name + (imp.isWildcard ? '.*' : '')));
            }
            finalImports.set(f.uri, { names, wild });
            this.qualifiedNames(f, types, (a, b, text) => add(f, TextEdit.replace(range(f, a, b), text)));
        }

        // 3. Renamed types (file renamed): every simple-name reference.
        const inImport = (f: FileEntry, off: number) => f.decls.imports.some(i => off >= i.start && off < i.end);
        for (const t of types) {
            if (t.newName === t.entry.decl.name) continue;
            for (const loc of this.features.findReferences({ kind: 'type', entry: t.entry }, true)) {
                const f = this.index.fileFor(loc.uri);
                if (!f || inImport(f, f.doc.offsetAt(loc.range.start))) continue;
                add(f, TextEdit.replace(loc.range, t.newName));
            }
        }

        // 4. Imports the move makes necessary.
        const needImport = (f: FileEntry, q: string) => {
            const pkg = q.slice(0, Math.max(0, q.lastIndexOf('.')));
            const fi = finalImports.get(f.uri)!;
            if (pkg === pkgAfter(f) || !pkg || fi.names.has(q) || fi.wild.has(pkg)) return;
            fi.names.add(q);
            const at = importInsertPosition(f);
            add(f, TextEdit.insert(at.pos, `${at.prefix}import ${q};${at.suffix}`));
        };
        //   a) Files using a moved type by simple name without an explicit import (same package,
        //      or a wildcard of a package that does not move as a whole).
        for (const t of types) {
            if (t.entry.file.decls.packageName === t.newPkg || t.entry.decl.outer) continue;
            const users = new Set<FileEntry>();
            for (const loc of this.features.findReferences({ kind: 'type', entry: t.entry }, false)) {
                const f = this.index.fileFor(loc.uri);
                if (!f || f.uri === t.entry.file.uri) continue;
                const off = f.doc.offsetAt(loc.range.start);
                if (inImport(f, off) || /\.\s*$/.test(f.text.slice(Math.max(0, off - 10), off))) continue;
                users.add(f);
            }
            for (const f of users) needImport(f, t.newQ);
        }
        //   b) Moved files' uses of types from the package they left.
        for (const m of moved) {
            if (m.oldPkg === m.newPkg || !m.oldPkg) continue;
            for (const e of this.samePackageTypesUsed(m.file)) {
                if (movedUris.has(e.file.uri)) continue;
                needImport(m.file, e.decl.qualifiedName);
            }
        }

        if (!edits.size) return null;
        return { changes: Object.fromEntries([...edits].map(([uri, es]) => [uri, dedupe(es)])) };
    }

    /** Each moved .sj file, with folders expanded to the files under them. */
    private expand(renames: FileRename[]): MovedFile[] {
        const out: MovedFile[] = [];
        const files = this.index.allFiles().filter(f => f.origin === 'workspace');
        const one = (f: FileEntry, newPath: string) => {
            const oldPkg = f.decls.packageName;
            // Outside a project's src/ the package is left alone.
            const newPkg = packageForPath(newPath) ?? oldPkg;
            out.push({ file: f, oldPkg, newPkg, oldBase: path.basename(f.fsPath, '.sj'), newBase: path.basename(newPath, '.sj') });
        };
        for (const r of renames) {
            const oldPath = uriToPath(r.oldUri), newPath = uriToPath(r.newUri);
            if (oldPath.endsWith('.sj') && !isDir(oldPath)) {
                const f = files.find(x => x.fsPath === oldPath);
                if (f && newPath.endsWith('.sj')) one(f, newPath);
                continue;
            }
            const prefix = oldPath + path.sep;
            for (const f of files) if (f.fsPath.startsWith(prefix)) one(f, path.join(newPath, f.fsPath.slice(prefix.length)));
        }
        return out;
    }

    /** Top-level and nested types of the moved files, with their new names. */
    private movedTypes(moved: MovedFile[]): MovedType[] {
        const out: MovedType[] = [];
        for (const m of moved) {
            const rename = m.oldBase !== m.newBase ? m.file.decls.types.find(t => t.name === m.oldBase) : undefined;
            if (m.oldPkg === m.newPkg && !rename) continue;
            for (const t of allTypes(m.file.decls)) {
                const entry = this.index.byQualifiedName(t.qualifiedName);
                if (!entry || entry.file !== m.file) continue;
                const top = outermost(t);
                const topNew = top === rename ? m.newBase : top.name;
                const rest = t.qualifiedName.slice(top.qualifiedName.length);
                const newQ = (m.newPkg ? m.newPkg + '.' : '') + topNew + rest;
                out.push({ entry, oldQ: t.qualifiedName, newQ, newName: t === rename ? m.newBase : t.name, newPkg: m.newPkg });
            }
        }
        // Longest first so `a.B.Inner` matches before `a.B`.
        return out.sort((x, y) => y.oldQ.length - x.oldQ.length);
    }

    /** Fully qualified uses (`old.pkg.Foo`) outside imports and the package line. */
    private qualifiedNames(f: FileEntry, types: MovedType[], replace: (a: number, b: number, text: string) => void) {
        if (!types.some(t => f.text.includes(t.oldQ))) return;
        const toks = tokenize(f.text);
        const skip = (off: number) => f.decls.imports.some(i => off >= i.start && off < i.end) || /^\s*package\b/.test(lineAt(f.text, off));
        for (let i = 0; i < toks.length; i++) {
            if (toks[i].kind !== 'ident' || toks[i - 1]?.text === '.' || skip(toks[i].start)) continue;
            const { text, end } = dotted(toks, i);
            const t = types.find(x => text === x.oldQ || text.startsWith(x.oldQ + '.'));
            if (!t || !t.oldQ.includes('.')) continue;
            // Only the type's own part; what follows (members) stays.
            const endOfType = endOfPrefix(toks, i, t.oldQ.split('.').length);
            replace(toks[i].start, endOfType, t.newQ);
            i = end;
        }
    }

    /** Workspace types in this file's own package that it refers to by simple name. */
    private samePackageTypesUsed(f: FileEntry): TypeEntry[] {
        const pkg = f.decls.packageName;
        const own = new Set(allTypes(f.decls).map(t => t.name));
        const out = new Map<string, TypeEntry>();
        const toks = tokenize(f.text);
        for (let i = 0; i < toks.length; i++) {
            const t = toks[i];
            if (t.kind !== 'ident' || !/^[A-Z]/.test(t.text) || own.has(t.text) || toks[i - 1]?.text === '.' || out.has(t.text)) continue;
            if (f.decls.imports.some(x => t.start >= x.start && t.start < x.end)) continue;
            const e = this.index.allTypes().find(x => x.decl.name === t.text && !x.decl.outer && x.file.decls.packageName === pkg && x.file.origin === 'workspace' && x.file !== f);
            if (e) out.set(t.text, e);
        }
        return [...out.values()];
    }
}

function outermost(t: TypeDecl): TypeDecl {
    while (t.outer) t = t.outer;
    return t;
}

function lineAt(text: string, off: number): string {
    const s = text.lastIndexOf('\n', off - 1) + 1;
    const e = text.indexOf('\n', off);
    return text.slice(s, e < 0 ? text.length : e);
}

/** `a.b.c` starting at token `i`: its text and last token index. */
function dotted(toks: Token[], i: number): { text: string; end: number } {
    let text = toks[i].text, k = i;
    while (toks[k + 1]?.text === '.' && toks[k + 2]?.kind === 'ident') { text += '.' + toks[k + 2].text; k += 2; }
    return { text, end: k };
}

/** End offset of the first `n` dotted segments starting at token `i`. */
function endOfPrefix(toks: Token[], i: number, n: number): number {
    return toks[i + 2 * (n - 1)].end;
}

/** Drop exact duplicates and edits nested in a larger one (a rewritten import vs. a rename). */
function dedupe(es: TextEdit[]): TextEdit[] {
    const key = (e: TextEdit) => `${e.range.start.line}:${e.range.start.character}-${e.range.end.line}:${e.range.end.character}|${e.newText}`;
    const seen = new Set<string>();
    const cmp = (a: { line: number; character: number }, b: { line: number; character: number }) => a.line - b.line || a.character - b.character;
    return es.filter(e => {
        const k = key(e);
        if (seen.has(k)) return false;
        seen.add(k);
        return !es.some(o => o !== e && cmp(o.range.start, e.range.start) <= 0 && cmp(o.range.end, e.range.end) >= 0
            && (cmp(o.range.start, e.range.start) < 0 || cmp(o.range.end, e.range.end) > 0));
    });
}
