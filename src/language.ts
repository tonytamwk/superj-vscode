// Editor intelligence over the structural scan: outline/breadcrumbs, completion, go to
// definition, hover, references, signature help and workspace symbols.

import * as vscode from 'vscode';
import { FileEntry, SymbolIndex, TypeEntry } from './index';
import {
    allTypes, CONTEXTUAL_KEYWORDS, KEYWORDS, LocalVar, MemberDecl, memberAt, PRIMITIVES, scanLocals,
    stripGenerics, Token, tokenize, TypeDecl, typeAt,
} from './scanner';

export const SELECTOR: vscode.DocumentSelector = { language: 'superj' };

// ---------------------------------------------------------------------------------------------
// Resolution

interface ResolvedType {
    /** Type text, e.g. `int[]`, `String`, `Foo` */
    text: string;
    entry?: TypeEntry;
    /** A type name used as a receiver: static members only. */
    isStatic: boolean;
}

export type Target =
    | { kind: 'type'; entry: TypeEntry }
    | { kind: 'member'; member: MemberDecl; owner: TypeEntry }
    | { kind: 'local'; local: LocalVar; file: FileEntry }
    | { kind: 'package'; name: string };

function normType(t: string): string {
    t = stripGenerics(t).replace(/\.\.\.$/, '[]');
    return t === 'string' ? 'String' : t;
}

function isArray(t: string) { return /\[[^\]]*\]$/.test(t); }
function elementType(t: string) { return t.replace(/\[[^\]]*\]$/, ''); }

export class Resolver {
    constructor(private index: SymbolIndex) { }

    private typeEntry(text: string, file: FileEntry, from?: TypeDecl): TypeEntry | undefined {
        if (PRIMITIVES.has(text) || isArray(text)) return undefined;
        return this.index.resolveType(text, file.decls, from);
    }

    private typed(text: string, file: FileEntry, from?: TypeDecl, isStatic = false): ResolvedType {
        text = normType(text);
        return { text, entry: this.typeEntry(text, file, from), isStatic };
    }

    entryForDecl(file: FileEntry, t: TypeDecl): TypeEntry {
        return this.index.byQualifiedName(t.qualifiedName) ?? { decl: t, file };
    }

    locals(file: FileEntry, offset: number): LocalVar[] {
        const m = memberAt(file.decls, offset);
        if (!m || (m.member.kind !== 'method' && m.member.kind !== 'constructor')) return [];
        return scanLocals(file.text, m.member, offset);
    }

    /** A member visible unqualified at `offset`: the current type, its supertypes, then enclosing types. */
    findUnqualifiedMember(file: FileEntry, offset: number, name: string, wantMethod: boolean | undefined) {
        for (let t = typeAt(file.decls, offset); t; t = t.outer) {
            const e = this.entryForDecl(file, t);
            const hit = this.index.membersOf(e).find(x => x.member.name === name && matchesKind(x.member, wantMethod));
            if (hit) return hit;
        }
        return undefined;
    }

    /** Resolve the chain of tokens ending just before a `.` (index `end`, exclusive). */
    resolveChain(file: FileEntry, toks: Token[], end: number, offset: number): ResolvedType | undefined {
        // Collect segments backward.
        type Seg = { name: string; call: boolean; index: number; isNew?: boolean; literal?: string };
        const segs: Seg[] = [];
        let i = end - 1;
        for (; ;) {
            if (i < 0) break;
            let index = 0;
            while (toks[i]?.text === ']') {
                let d = 0;
                for (; i >= 0; i--) {
                    if (toks[i].text === ']') d++;
                    else if (toks[i].text === '[' && --d === 0) break;
                }
                i--;
                index++;
            }
            let call = false;
            if (toks[i]?.text === ')') {
                let d = 0;
                for (; i >= 0; i--) {
                    if (toks[i].text === ')') d++;
                    else if (toks[i].text === '(' && --d === 0) break;
                }
                i--;
                call = true;
            }
            const t = toks[i];
            if (!t) return undefined;
            if (t.kind === 'string') { segs.unshift({ name: '', call: false, index, literal: 'String' }); i--; break; }
            if (t.kind !== 'ident' && !(t.kind === 'keyword' && ['this', 'super', 'string'].includes(t.text))) {
                if (t.kind === 'keyword' && PRIMITIVES.has(t.text) && !call) { segs.unshift({ name: t.text, call: false, index }); i--; break; }
                return undefined;
            }
            const isNew = toks[i - 1]?.text === 'new';
            segs.unshift({ name: t.text, call, index, isNew });
            i--;
            if (isNew) break;
            if (toks[i]?.text === '.' && !danglingDot(file.text, toks, i)) { i--; continue; }
            break;
        }
        if (!segs.length) return undefined;
        const from = typeAt(file.decls, offset);
        let cur: ResolvedType | undefined;
        // Qualified type names (a.b.C): try longest prefix that names a type.
        let start = 0;
        if (!segs[0].call && !segs[0].literal) {
            for (let k = segs.length; k >= 2; k--) {
                if (segs.slice(0, k).some(s => s.call || s.index)) continue;
                const q = segs.slice(0, k).map(s => s.name).join('.');
                const e = this.index.byQualifiedName(q);
                if (e) { cur = { text: e.decl.name, entry: e, isStatic: true }; start = k; break; }
            }
        }
        if (!cur) {
            const s0 = segs[0];
            start = 1;
            if (s0.literal) cur = this.typed(s0.literal, file, from);
            else if (s0.isNew) cur = this.typed(s0.name, file, from);
            else if (s0.name === 'this' && from) cur = { text: from.name, entry: this.entryForDecl(file, from), isStatic: false };
            else if (s0.name === 'super' && from) {
                const sup = this.index.supertypes(this.entryForDecl(file, from))[0];
                cur = sup ? { text: sup.decl.name, entry: sup, isStatic: false } : undefined;
            } else if (s0.call) {
                const m = this.findUnqualifiedMember(file, offset, s0.name, true);
                if (m) cur = this.typed(m.member.type, m.owner.file, m.owner.decl);
            } else {
                const local = this.locals(file, offset).filter(l => l.name === s0.name).pop();
                if (local) cur = this.typed(local.type, file, from);
                else {
                    const m = this.findUnqualifiedMember(file, offset, s0.name, false);
                    if (m) cur = this.typed(m.member.type, m.owner.file, m.owner.decl);
                    else {
                        const e = this.index.resolveType(s0.name, file.decls, from);
                        if (e) cur = { text: e.decl.name, entry: e, isStatic: true };
                    }
                }
            }
            if (cur && s0.index && !s0.isNew) cur = this.index1(cur, s0.index, file, from);
        }
        for (let k = start; k < segs.length && cur; k++) {
            const s = segs[k];
            if (!s.call && s.name === 'length' && isArray(cur.text)) { cur = { text: 'int', isStatic: false }; continue; }
            if (!cur.entry) return undefined;
            const hit = this.index.membersOf(cur.entry).find(x => x.member.name === s.name && matchesKind(x.member, s.call));
            if (!hit) {
                const inner = !s.call ? cur.entry.decl.types.find(t => t.name === s.name) : undefined;
                if (inner) { cur = { text: inner.name, entry: this.entryForDecl(cur.entry.file, inner), isStatic: true }; continue; }
                return undefined;
            }
            cur = this.typed(hit.member.type, hit.owner.file, hit.owner.decl);
            if (s.index) cur = this.index1(cur, s.index, file, from);
        }
        return cur;
    }

    private index1(t: ResolvedType, n: number, file: FileEntry, from?: TypeDecl): ResolvedType {
        let text = t.text;
        for (let i = 0; i < n; i++) text = elementType(text);
        return this.typed(text, file, from);
    }

    /** What the identifier at `pos` refers to. */
    resolveAt(doc: vscode.TextDocument, pos: vscode.Position): { target: Target; range: vscode.Range } | undefined {
        const range = doc.getWordRangeAtPosition(pos, /[A-Za-z_$][\w$]*/);
        if (!range) return undefined;
        const file = this.index.fileFor(doc);
        const word = doc.getText(range);
        const offset = doc.offsetAt(range.start);
        const from = typeAt(file.decls, offset);

        // import / package statements
        const line = doc.lineAt(pos.line).text;
        const im = /^\s*import\s+(?:static\s+)?([\w.]+)/.exec(line);
        if (im) {
            const full = im[1];
            const startCol = line.indexOf(full);
            const upto = full.slice(0, doc.offsetAt(range.end) - doc.offsetAt(new vscode.Position(pos.line, startCol)));
            const e = this.index.byQualifiedName(upto);
            if (e) return { target: { kind: 'type', entry: e }, range };
            const parent = upto.split('.').slice(0, -1).join('.');
            const pe = this.index.byQualifiedName(parent);
            if (pe) {
                const m = pe.decl.members.find(x => x.name === word);
                if (m) return { target: { kind: 'member', member: m, owner: pe }, range };
            }
            return { target: { kind: 'package', name: upto }, range };
        }

        const lineToks = tokenize(file.text, Math.max(0, offset - 4000), doc.offsetAt(range.end) + 1);
        const idx = lineToks.findIndex(t => t.start === offset);
        const next = lineToks[idx + 1];
        const isCall = next?.text === '(';
        const prev = lineToks[idx - 1];
        if (prev?.text === '.' && idx > 0 && !danglingDot(file.text, lineToks, idx - 1)) {
            const recv = this.resolveChain(file, lineToks, idx - 1, offset);
            if (recv && word === 'length' && isArray(recv.text)) return undefined;
            if (recv?.entry) {
                const hit = this.index.membersOf(recv.entry).find(x => x.member.name === word && matchesKind(x.member, isCall));
                if (hit) return { target: { kind: 'member', ...hit }, range };
                const inner = recv.entry.decl.types.find(t => t.name === word);
                if (inner) return { target: { kind: 'type', entry: this.entryForDecl(recv.entry.file, inner) }, range };
            }
            // Qualified type name a.b.C
            const q = this.qualifiedBefore(lineToks, idx);
            const e = q && this.index.byQualifiedName(q);
            if (e) return { target: { kind: 'type', entry: e }, range };
            if (recv) return undefined;
        }
        if (prev?.text === 'new' || (word[0] >= 'A' && word[0] <= 'Z' && !isCall)) {
            const e = this.index.resolveType(word, file.decls, from);
            if (e) {
                if (prev?.text === 'new') {
                    const ctor = e.decl.members.find(m => m.kind === 'constructor');
                    if (ctor && isCall) return { target: { kind: 'type', entry: e }, range };
                }
                return { target: { kind: 'type', entry: e }, range };
            }
        }
        // Declaration names resolve to themselves.
        for (const t of allTypes(file.decls)) {
            if (t.nameStart === offset) return { target: { kind: 'type', entry: this.entryForDecl(file, t) }, range };
            const m = t.members.find(x => x.nameStart === offset);
            if (m) return { target: { kind: 'member', member: m, owner: this.entryForDecl(file, t) }, range };
        }
        if (!isCall) {
            const local = this.locals(file, offset + word.length).filter(l => l.name === word && l.offset <= offset).pop();
            if (local) return { target: { kind: 'local', local, file }, range };
        }
        const m = this.findUnqualifiedMember(file, offset, word, isCall);
        if (m) return { target: { kind: 'member', ...m }, range };
        const e = this.index.resolveType(word, file.decls, from);
        if (e) return { target: { kind: 'type', entry: e }, range };
        return undefined;
    }

    private qualifiedBefore(toks: Token[], idx: number): string | undefined {
        const parts = [toks[idx].text];
        let i = idx - 1;
        while (toks[i]?.text === '.' && toks[i - 1]?.kind === 'ident') { parts.unshift(toks[i - 1].text); i -= 2; }
        return parts.length > 1 ? parts.join('.') : undefined;
    }

    location(target: Target): vscode.Location | undefined {
        switch (target.kind) {
            case 'type': return this.index.location(target.entry.file, target.entry.decl.nameStart, target.entry.decl.name.length);
            case 'member': return this.index.location(target.owner.file, target.member.nameStart, target.member.name.length);
            case 'local': return this.index.location(target.file, target.local.offset, target.local.name.length);
            default: return undefined;
        }
    }
}

/** A `.` that ends its line while the next token starts a new one: half-typed code, not a chain. */
function danglingDot(text: string, toks: Token[], dotIdx: number): boolean {
    const dot = toks[dotIdx], next = toks[dotIdx + 1], before = toks[dotIdx - 1];
    if (!dot || !next) return false;
    const breakAfter = text.slice(dot.end, next.start).includes('\n');
    const breakBefore = before ? text.slice(before.end, dot.start).includes('\n') : false;
    return breakAfter && !breakBefore;
}

function matchesKind(m: MemberDecl, wantMethod: boolean | undefined) {
    if (wantMethod === undefined) return true;
    return wantMethod ? (m.kind === 'method' || m.kind === 'constructor') : (m.kind === 'field' || m.kind === 'enumConstant');
}

// ---------------------------------------------------------------------------------------------
// Presentation helpers

export function memberSignature(m: MemberDecl, owner?: TypeDecl): string {
    const mods = m.modifiers.filter(x => x !== 'default').join(' ');
    const pre = mods ? mods + ' ' : '';
    switch (m.kind) {
        case 'method': return `${pre}${m.type} ${m.name}(${m.params})`;
        case 'constructor': return `${pre}${m.name}(${m.params})`;
        case 'enumConstant': return `${owner?.name ?? ''}.${m.name}`;
        default: return `${pre}${m.type} ${m.name}`;
    }
}

function typeSignature(t: TypeDecl): string {
    let s = `${t.modifiers.join(' ')} ${t.kind} ${t.qualifiedName}${t.typeParams}`.trim();
    if (t.extendsTypes.length) s += ` extends ${t.extendsTypes.join(', ')}`;
    if (t.implementsTypes.length) s += ` implements ${t.implementsTypes.join(', ')}`;
    return s;
}

/** `// doc:` lines or a `/** … *\/` block right above a declaration. */
function docComment(text: string, declStart: number): string | undefined {
    const before = text.slice(Math.max(0, declStart - 3000), declStart);
    const lines = before.split('\n');
    lines.pop(); // the declaration line's own indentation
    const out: string[] = [];
    while (lines.length) {
        const l = lines[lines.length - 1].trim();
        if (l.startsWith('//')) { out.unshift(l.replace(/^\/\/\s?(doc:\s*)?/, '')); lines.pop(); continue; }
        if (l.endsWith('*/')) {
            const block: string[] = [];
            while (lines.length) {
                const x = lines.pop()!.trim();
                block.unshift(x);
                if (x.startsWith('/*')) break;
            }
            return block.join('\n').replace(/^\/\*\*?\s?/, '').replace(/\*\/$/, '')
                .split('\n').map(x => x.replace(/^\s*\*\s?/, '')).join('\n').trim() || undefined;
        }
        break;
    }
    return out.length ? out.join('\n') : undefined;
}

function hoverFor(target: Target): vscode.MarkdownString | undefined {
    const md = new vscode.MarkdownString();
    switch (target.kind) {
        case 'type': {
            md.appendCodeblock(typeSignature(target.entry.decl), 'superj');
            const d = docComment(target.entry.file.text, target.entry.decl.start);
            if (d) md.appendMarkdown('\n' + d);
            if (target.entry.file.origin !== 'workspace') md.appendMarkdown(`\n\n*${target.entry.file.origin === 'sdk' ? 'SuperJ SDK' : 'dependency'}*`);
            return md;
        }
        case 'member': {
            md.appendCodeblock(memberSignature(target.member, target.owner.decl), 'superj');
            md.appendMarkdown(`in \`${target.owner.decl.qualifiedName}\``);
            const d = docComment(target.owner.file.text, target.member.start);
            if (d) md.appendMarkdown('\n\n' + d);
            return md;
        }
        case 'local':
            md.appendCodeblock(`${target.local.type} ${target.local.name}`, 'superj');
            md.appendMarkdown(target.local.isParam ? 'parameter' : 'local variable');
            return md;
        case 'package':
            md.appendCodeblock(`package ${target.name}`, 'superj');
            return md;
    }
}

const TYPE_KIND: Record<string, vscode.SymbolKind> = {
    class: vscode.SymbolKind.Class, interface: vscode.SymbolKind.Interface,
    enum: vscode.SymbolKind.Enum, struct: vscode.SymbolKind.Struct,
};

const MEMBER_KIND: Record<string, vscode.SymbolKind> = {
    method: vscode.SymbolKind.Method, constructor: vscode.SymbolKind.Constructor,
    field: vscode.SymbolKind.Field, enumConstant: vscode.SymbolKind.EnumMember,
};

const COMPLETION_TYPE_KIND: Record<string, vscode.CompletionItemKind> = {
    class: vscode.CompletionItemKind.Class, interface: vscode.CompletionItemKind.Interface,
    enum: vscode.CompletionItemKind.Enum, struct: vscode.CompletionItemKind.Struct,
};

const COMPLETION_MEMBER_KIND: Record<string, vscode.CompletionItemKind> = {
    method: vscode.CompletionItemKind.Method, constructor: vscode.CompletionItemKind.Constructor,
    field: vscode.CompletionItemKind.Field, enumConstant: vscode.CompletionItemKind.EnumMember,
};

// ---------------------------------------------------------------------------------------------
// Providers

export function registerLanguageFeatures(ctx: vscode.ExtensionContext, index: SymbolIndex) {
    const resolver = new Resolver(index);

    ctx.subscriptions.push(
        vscode.languages.registerDocumentSymbolProvider(SELECTOR, {
            provideDocumentSymbols(doc) {
                const file = index.fileFor(doc);
                const pos = (o: number) => doc.positionAt(o);
                const conv = (t: TypeDecl): vscode.DocumentSymbol => {
                    const sel = new vscode.Range(pos(t.nameStart), pos(t.nameStart + t.name.length));
                    const s = new vscode.DocumentSymbol(t.name, t.kind, TYPE_KIND[t.kind], new vscode.Range(pos(t.start), pos(t.end)), sel);
                    const kids: vscode.DocumentSymbol[] = t.members.map(m => {
                        const msel = new vscode.Range(pos(m.nameStart), pos(m.nameStart + m.name.length));
                        const full = new vscode.Range(pos(m.start), pos(Math.max(m.end, m.nameStart + m.name.length)));
                        const detail = m.kind === 'method' ? `(${m.params}) : ${m.type}` :
                            m.kind === 'constructor' ? `(${m.params})` : m.kind === 'field' ? m.type : '';
                        return new vscode.DocumentSymbol(m.name, detail, MEMBER_KIND[m.kind], full.contains(msel) ? full : msel, msel);
                    });
                    kids.push(...t.types.map(conv));
                    kids.sort((a, b) => a.range.start.compareTo(b.range.start));
                    s.children = kids;
                    return s;
                };
                return file.decls.types.map(conv);
            },
        }, { label: 'SuperJ' }),

        vscode.languages.registerWorkspaceSymbolProvider({
            provideWorkspaceSymbols(query) {
                const q = query.toLowerCase();
                const out: vscode.SymbolInformation[] = [];
                for (const f of index.allFiles()) {
                    if (f.origin === 'sdk' && q.length < 2) continue;
                    for (const t of allTypes(f.decls)) {
                        if (fuzzy(t.name, q)) out.push(new vscode.SymbolInformation(t.name, TYPE_KIND[t.kind], f.decls.packageName, index.location(f, t.nameStart, t.name.length)));
                        for (const m of t.members) {
                            if (m.kind === 'constructor') continue;
                            if (fuzzy(m.name, q)) out.push(new vscode.SymbolInformation(m.name, MEMBER_KIND[m.kind], t.name, index.location(f, m.nameStart, m.name.length)));
                        }
                    }
                    if (out.length > 2000) break;
                }
                return out;
            },
        }),

        vscode.languages.registerDefinitionProvider(SELECTOR, {
            provideDefinition(doc, pos) {
                const r = resolver.resolveAt(doc, pos);
                return r ? resolver.location(r.target) : undefined;
            },
        }),

        vscode.languages.registerHoverProvider(SELECTOR, {
            provideHover(doc, pos) {
                const r = resolver.resolveAt(doc, pos);
                if (!r) return undefined;
                const md = hoverFor(r.target);
                return md ? new vscode.Hover(md, r.range) : undefined;
            },
        }),

        vscode.languages.registerReferenceProvider(SELECTOR, {
            provideReferences(doc, pos, context) {
                const r = resolver.resolveAt(doc, pos);
                if (!r) return [];
                return findReferences(index, resolver, r.target, context.includeDeclaration);
            },
        }),

        vscode.languages.registerDocumentHighlightProvider(SELECTOR, {
            provideDocumentHighlights(doc, pos) {
                const r = resolver.resolveAt(doc, pos);
                if (!r) return [];
                const file = index.fileFor(doc);
                return findReferences(index, resolver, r.target, true, file)
                    .map(l => new vscode.DocumentHighlight(l.range));
            },
        }),

        vscode.languages.registerRenameProvider(SELECTOR, {
            prepareRename(doc, pos) {
                const r = resolver.resolveAt(doc, pos);
                if (!r || r.target.kind === 'package') throw new Error('This element cannot be renamed.');
                const loc = resolver.location(r.target);
                if (!loc || index.allFiles().find(f => f.uri.toString() === loc.uri.toString())?.origin !== 'workspace') {
                    throw new Error('Only declarations in this workspace can be renamed.');
                }
                return r.range;
            },
            provideRenameEdits(doc, pos, newName) {
                const r = resolver.resolveAt(doc, pos);
                if (!r) return undefined;
                const edit = new vscode.WorkspaceEdit();
                for (const l of findReferences(index, resolver, r.target, true)) edit.replace(l.uri, l.range, newName);
                if (r.target.kind === 'type') {
                    // Renaming a top-level public type: rename its file too, as SuperJ expects Name.sj.
                    const e = r.target.entry;
                    if (!e.decl.outer && e.file.uri.fsPath.endsWith(`/${e.decl.name}.sj`)) {
                        edit.renameFile(e.file.uri, vscode.Uri.joinPath(e.file.uri, '..', `${newName}.sj`));
                    }
                }
                return edit;
            },
        }),

        vscode.languages.registerCompletionItemProvider(SELECTOR, new Completion(index, resolver), '.', '@'),

        vscode.languages.registerSignatureHelpProvider(SELECTOR, {
            provideSignatureHelp(doc, pos) {
                return signatureHelp(index, resolver, doc, pos);
            },
        }, '(', ','),
    );
    return resolver;
}

function fuzzy(name: string, q: string) {
    if (!q) return true;
    const n = name.toLowerCase();
    let i = 0;
    for (const ch of n) if (ch === q[i]) i++;
    return i === q.length;
}

/** Identifier occurrences that resolve to the same declaration. */
export function findReferences(index: SymbolIndex, resolver: Resolver, target: Target, includeDecl: boolean, only?: FileEntry): vscode.Location[] {
    const decl = resolver.location(target);
    const name = target.kind === 'type' ? target.entry.decl.name :
        target.kind === 'member' ? target.member.name :
            target.kind === 'local' ? target.local.name : undefined;
    if (!name || !decl) return [];
    const out: vscode.Location[] = [];
    const files = only ? [only] : target.kind === 'local' ? [target.file] : index.allFiles().filter(f => f.origin === 'workspace');
    for (const f of files) {
        if (!f.text.includes(name)) continue;
        const toks = tokenize(f.text);
        let doc: vscode.TextDocument | undefined;
        for (const t of toks) {
            if (t.text !== name || t.kind !== 'ident') continue;
            const loc = index.location(f, t.start, name.length);
            const isDecl = loc.uri.toString() === decl.uri.toString() && loc.range.isEqual(decl.range);
            if (isDecl) { if (includeDecl) out.push(loc); continue; }
            doc ??= vscode.workspace.textDocuments.find(d => d.uri.toString() === f.uri.toString());
            const r = doc ? resolver.resolveAt(doc, loc.range.start) : resolveInText(resolver, f, t.start);
            const rl = r && resolver.location(r.target);
            if (rl && rl.uri.toString() === decl.uri.toString() && rl.range.isEqual(decl.range)) out.push(loc);
        }
    }
    return out;
}

/** Resolve inside a file that is not open, through a lightweight TextDocument stand-in. */
function resolveInText(resolver: Resolver, f: FileEntry, offset: number) {
    const doc = fakeDocument(f);
    const p = f.lines.position(offset);
    return resolver.resolveAt(doc, new vscode.Position(p.line, p.character));
}

function fakeDocument(f: FileEntry): vscode.TextDocument {
    const lines = f.text.split('\n');
    const offsetAt = (p: vscode.Position) => {
        let o = 0;
        for (let i = 0; i < p.line && i < lines.length; i++) o += lines[i].length + 1;
        return o + p.character;
    };
    const positionAt = (o: number) => { const p = f.lines.position(o); return new vscode.Position(p.line, p.character); };
    return {
        uri: f.uri, fileName: f.uri.fsPath, languageId: 'superj', version: 0, isDirty: false, isClosed: true, isUntitled: false,
        eol: vscode.EndOfLine.LF, lineCount: lines.length, encoding: 'utf8',
        getText: (r?: vscode.Range) => r ? f.text.slice(offsetAt(r.start), offsetAt(r.end)) : f.text,
        offsetAt, positionAt,
        lineAt: (x: number | vscode.Position) => {
            const n = typeof x === 'number' ? x : x.line;
            const text = lines[n] ?? '';
            return {
                lineNumber: n, text, range: new vscode.Range(n, 0, n, text.length),
                rangeIncludingLineBreak: new vscode.Range(n, 0, n + 1, 0),
                firstNonWhitespaceCharacterIndex: text.search(/\S|$/), isEmptyOrWhitespace: !text.trim(),
            };
        },
        getWordRangeAtPosition: (p: vscode.Position, re?: RegExp) => {
            const text = lines[p.line] ?? '';
            const rx = new RegExp((re ?? /[A-Za-z_$][\w$]*/).source, 'g');
            let m: RegExpExecArray | null;
            while ((m = rx.exec(text))) {
                if (m.index <= p.character && p.character <= m.index + m[0].length) return new vscode.Range(p.line, m.index, p.line, m.index + m[0].length);
                if (!m[0].length) rx.lastIndex++;
            }
            return undefined;
        },
        validateRange: (r: vscode.Range) => r,
        validatePosition: (p: vscode.Position) => p,
        save: async () => false,
    } as unknown as vscode.TextDocument;
}

// ---------------------------------------------------------------------------------------------
// Completion

class Completion implements vscode.CompletionItemProvider {
    constructor(private index: SymbolIndex, private resolver: Resolver) { }

    provideCompletionItems(doc: vscode.TextDocument, pos: vscode.Position): vscode.CompletionItem[] | vscode.CompletionList {
        const file = this.index.fileFor(doc);
        const offset = doc.offsetAt(pos);
        const line = doc.lineAt(pos.line).text.slice(0, pos.character);

        if (inCommentOrString(file.text, offset)) return [];

        const imp = /^\s*import\s+(?:static\s+)?([\w.]*)$/.exec(line);
        if (imp) return this.importCompletions(imp[1]);
        if (/^\s*package\s+[\w.]*$/.test(line)) return this.index.packages().map(p => new vscode.CompletionItem(p, vscode.CompletionItemKind.Module));

        if (/@\w*$/.test(line)) {
            return ['Override', 'Test', 'Ignore', 'VisibleForTesting', 'NoBoundsCheck', 'NoWarn', 'Scratch', 'Writes', 'NoRetain', 'NoAllocEscape', 'AllocatesPerCall']
                .map(a => { const c = new vscode.CompletionItem(a, vscode.CompletionItemKind.Keyword); c.detail = 'annotation'; return c; });
        }

        // Member access: `<expr>.<prefix>`
        const dot = /\.\s*([A-Za-z_$][\w$]*)?$/.exec(line);
        if (dot) {
            const dotOffset = doc.offsetAt(pos) - dot[0].length;
            const toks = tokenize(file.text, Math.max(0, dotOffset - 4000), dotOffset);
            const recv = this.resolver.resolveChain(file, toks, toks.length, offset);
            if (recv) return this.memberCompletions(recv.entry, recv.isStatic, recv.text, file, offset);
            // Package prefix (a.b.) or unknown receiver: packages/classes, then every member name.
            const q = /([\w.]+)\.\s*[\w$]*$/.exec(line)?.[1];
            const pkgItems = q ? this.packageMembers(q) : [];
            if (pkgItems.length) return pkgItems;
            return this.anyMemberNames();
        }
        return this.scopeCompletions(file, offset, doc);
    }

    private importCompletions(typed: string): vscode.CompletionItem[] {
        const base = typed.includes('.') ? typed.slice(0, typed.lastIndexOf('.')) : '';
        const out = new Map<string, vscode.CompletionItem>();
        for (const p of this.index.packages()) {
            if (base && !p.startsWith(base + '.')) continue;
            const rest = base ? p.slice(base.length + 1) : p;
            const seg = rest.split('.')[0];
            if (seg && !out.has(seg)) out.set(seg, new vscode.CompletionItem(seg, vscode.CompletionItemKind.Module));
        }
        if (base) {
            for (const t of this.index.allTypes()) {
                if (t.decl.outer || t.file.decls.packageName !== base) continue;
                const c = new vscode.CompletionItem(t.decl.name, COMPLETION_TYPE_KIND[t.decl.kind]);
                c.detail = t.decl.qualifiedName;
                out.set(t.decl.name, c);
            }
            out.set('*', new vscode.CompletionItem('*', vscode.CompletionItemKind.Module));
        }
        return [...out.values()];
    }

    private packageMembers(q: string): vscode.CompletionItem[] {
        const out: vscode.CompletionItem[] = [];
        const seen = new Set<string>();
        for (const p of this.index.packages()) {
            if (!p.startsWith(q + '.')) continue;
            const seg = p.slice(q.length + 1).split('.')[0];
            if (!seen.has(seg)) { seen.add(seg); out.push(new vscode.CompletionItem(seg, vscode.CompletionItemKind.Module)); }
        }
        for (const t of this.index.allTypes()) {
            if (t.decl.outer || t.file.decls.packageName !== q) continue;
            const c = new vscode.CompletionItem(t.decl.name, COMPLETION_TYPE_KIND[t.decl.kind]);
            c.detail = t.decl.qualifiedName;
            out.push(c);
        }
        return out;
    }

    private memberCompletions(entry: TypeEntry | undefined, isStatic: boolean, typeText: string, file: FileEntry, offset: number): vscode.CompletionItem[] {
        const out: vscode.CompletionItem[] = [];
        if (isArray(typeText)) {
            const c = new vscode.CompletionItem('length', vscode.CompletionItemKind.Field);
            c.detail = 'int';
            out.push(c);
            return out;
        }
        if (!entry) return out;
        const inside = typeAt(file.decls, offset);
        const seen = new Set<string>();
        for (const { member: m, owner } of this.index.membersOf(entry)) {
            if (m.kind === 'constructor') continue;
            if (isStatic && !m.isStatic) continue;
            if (m.modifiers.includes('private') && owner.decl.qualifiedName !== inside?.qualifiedName) continue;
            out.push(this.memberItem(m, owner, seen));
        }
        if (isStatic) {
            for (const t of entry.decl.types) {
                const c = new vscode.CompletionItem(t.name, COMPLETION_TYPE_KIND[t.kind]);
                c.detail = t.qualifiedName;
                out.push(c);
            }
            if (entry.decl.kind === 'class' || entry.decl.kind === 'enum') {
                const c = new vscode.CompletionItem('class', vscode.CompletionItemKind.Keyword);
                out.push(c);
            }
        }
        return out;
    }

    private memberItem(m: MemberDecl, owner: TypeEntry, seen?: Set<string>): vscode.CompletionItem {
        const isMethod = m.kind === 'method';
        const label: vscode.CompletionItemLabel = {
            label: m.name,
            detail: isMethod ? `(${m.params})` : undefined,
            description: isMethod ? m.type : m.kind === 'enumConstant' ? owner.decl.name : m.type,
        };
        const c = new vscode.CompletionItem(label, COMPLETION_MEMBER_KIND[m.kind]);
        c.filterText = m.name;
        c.sortText = (owner.decl.kind === 'class' && owner.decl.qualifiedName === 'sj.lang.Object' ? '2' : '1') + m.name;
        if (isMethod) {
            c.insertText = new vscode.SnippetString(m.params.trim() ? `${m.name}($0)` : `${m.name}()`);
            c.command = m.params.trim() ? { command: 'editor.action.triggerParameterHints', title: '' } : undefined;
            if (seen) {
                // Overloads: show each, but only one is preselected.
                const key = m.name;
                if (seen.has(key)) c.sortText += '~';
                seen.add(key);
            }
        }
        c.documentation = new vscode.MarkdownString().appendCodeblock(memberSignature(m, owner.decl), 'superj')
            .appendMarkdown(`in \`${owner.decl.qualifiedName}\``);
        return c;
    }

    private anyMemberNames(): vscode.CompletionItem[] {
        const out = new Map<string, vscode.CompletionItem>();
        for (const t of this.index.allTypes()) {
            for (const m of t.decl.members) {
                if (m.kind === 'constructor' || out.has(m.name)) continue;
                const c = new vscode.CompletionItem(m.name, COMPLETION_MEMBER_KIND[m.kind]);
                c.sortText = '9' + m.name;
                out.set(m.name, c);
            }
        }
        return [...out.values()];
    }

    private scopeCompletions(file: FileEntry, offset: number, doc: vscode.TextDocument): vscode.CompletionList {
        const out: vscode.CompletionItem[] = [];
        const seen = new Set<string>();
        // Locals and parameters (nearest first).
        for (const l of this.resolver.locals(file, offset).reverse()) {
            if (seen.has(l.name)) continue;
            seen.add(l.name);
            const c = new vscode.CompletionItem({ label: l.name, description: l.type }, vscode.CompletionItemKind.Variable);
            c.sortText = '0' + l.name;
            out.push(c);
        }
        // Members of the enclosing types.
        const here = memberAt(file.decls, offset);
        const staticCtx = here?.member.isStatic ?? false;
        for (let t = typeAt(file.decls, offset); t; t = t.outer) {
            const e = this.resolver.entryForDecl(file, t);
            for (const { member: m, owner } of this.index.membersOf(e)) {
                if (m.kind === 'constructor' || seen.has(m.name)) continue;
                if (staticCtx && !m.isStatic && t === typeAt(file.decls, offset)) continue;
                seen.add(m.name);
                const c = this.memberItem(m, owner);
                c.sortText = '1' + m.name;
                out.push(c);
            }
        }
        // Keywords.
        for (const k of [...KEYWORDS, ...CONTEXTUAL_KEYWORDS]) {
            if (seen.has(k)) continue;
            const c = new vscode.CompletionItem(k, vscode.CompletionItemKind.Keyword);
            c.sortText = '3' + k;
            out.push(c);
        }
        // Types, with auto-import.
        const importLine = importInsertPosition(file, doc);
        const imported = new Set(file.decls.imports.map(i => i.name));
        const wild = new Set(file.decls.imports.filter(i => i.isWildcard).map(i => i.name));
        const names = new Set<string>();
        for (const t of this.index.allTypes()) {
            if (t.decl.outer) continue;
            const pkg = t.file.decls.packageName;
            const key = t.decl.qualifiedName;
            if (names.has(key)) continue;
            names.add(key);
            const c = new vscode.CompletionItem({ label: t.decl.name, description: pkg || undefined }, COMPLETION_TYPE_KIND[t.decl.kind]);
            c.filterText = t.decl.name;
            const visible = !pkg || pkg === file.decls.packageName || pkg === 'sj.lang' || imported.has(key) || wild.has(pkg);
            c.sortText = (visible ? '2' : '4') + t.decl.name;
            c.detail = t.file.origin === 'sdk' ? 'SDK' : undefined;
            if (!visible && importLine) {
                const clash = [...imported].some(i => i.endsWith('.' + t.decl.name));
                if (!clash) c.additionalTextEdits = [vscode.TextEdit.insert(importLine.pos, `${importLine.prefix}import ${key};${importLine.suffix}`)];
            }
            out.push(c);
        }
        for (const t of allTypes(file.decls)) {
            if (names.has(t.qualifiedName)) continue;
            out.push(new vscode.CompletionItem(t.name, COMPLETION_TYPE_KIND[t.kind]));
        }
        return new vscode.CompletionList(out, false);
    }
}

function importInsertPosition(file: FileEntry, doc: vscode.TextDocument): { pos: vscode.Position; prefix: string; suffix: string } | undefined {
    const imports = file.decls.imports;
    if (imports.length) {
        const last = imports[imports.length - 1];
        const line = doc.positionAt(last.end).line;
        return { pos: new vscode.Position(line + 1, 0), prefix: '', suffix: '\n' };
    }
    const m = /^\s*package\s+[\w.]+\s*;[^\n]*\n?/m.exec(file.text);
    if (m) {
        const line = doc.positionAt(m.index + m[0].length - 1).line;
        return { pos: new vscode.Position(line + 1, 0), prefix: '\n', suffix: '\n' };
    }
    // After a leading `// UNIT` marker / header comments.
    let line = 0;
    while (line < doc.lineCount && /^\s*\/\//.test(doc.lineAt(line).text)) line++;
    return { pos: new vscode.Position(line, 0), prefix: '', suffix: '\n' + (line > 0 ? '' : '\n') };
}

function inCommentOrString(text: string, offset: number): boolean {
    // Scan the current line plus any open block comment from earlier.
    const lastBlockOpen = text.lastIndexOf('/*', offset);
    if (lastBlockOpen >= 0 && text.indexOf('*/', lastBlockOpen) === -1 || (lastBlockOpen >= 0 && text.indexOf('*/', lastBlockOpen) >= offset)) {
        // inside an unterminated or still-open block comment (unless the `/*` itself is in a string/line comment)
        const lineStart = text.lastIndexOf('\n', lastBlockOpen) + 1;
        const pre = text.slice(lineStart, lastBlockOpen);
        if (!pre.includes('//') && (pre.split('"').length % 2 === 1)) return true;
    }
    const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
    const line = text.slice(lineStart, offset);
    let inStr: string | null = null;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inStr) {
            if (ch === '\\') { i++; continue; }
            if (ch === inStr) inStr = null;
            continue;
        }
        if (ch === '"' || ch === '\'') { inStr = ch; continue; }
        if (ch === '/' && line[i + 1] === '/') return true;
    }
    return inStr !== null;
}

// ---------------------------------------------------------------------------------------------
// Signature help

function signatureHelp(index: SymbolIndex, resolver: Resolver, doc: vscode.TextDocument, pos: vscode.Position): vscode.SignatureHelp | undefined {
    const file = index.fileFor(doc);
    const offset = doc.offsetAt(pos);
    const toks = tokenize(file.text, Math.max(0, offset - 4000), offset);
    // Find the unclosed `(` and count top-level commas.
    let depth = 0, commas = 0, i = toks.length - 1;
    for (; i >= 0; i--) {
        const t = toks[i].text;
        if (t === ')' || t === ']' || t === '}') depth++;
        else if (t === '(' || t === '[' || t === '{') {
            if (depth === 0) { if (t === '(') break; return undefined; }
            depth--;
        } else if (t === ',' && depth === 0) commas++;
        else if (t === ';' && depth === 0) return undefined;
    }
    if (i <= 0) return undefined;
    const nameTok = toks[i - 1];
    if (nameTok.kind !== 'ident') return undefined;
    let candidates: { member: MemberDecl; owner: TypeEntry }[] = [];
    const from = typeAt(file.decls, offset);
    if (toks[i - 2]?.text === 'new') {
        const e = index.resolveType(nameTok.text, file.decls, from);
        if (e) candidates = e.decl.members.filter(m => m.kind === 'constructor').map(member => ({ member, owner: e }));
    } else if (toks[i - 2]?.text === '.') {
        const recv = resolver.resolveChain(file, toks, i - 2, offset);
        if (recv?.entry) candidates = index.membersOf(recv.entry).filter(x => x.member.name === nameTok.text && x.member.kind === 'method');
    } else {
        for (let t = from; t; t = t.outer) {
            candidates = index.membersOf(resolver.entryForDecl(file, t)).filter(x => x.member.name === nameTok.text && x.member.kind === 'method');
            if (candidates.length) break;
        }
    }
    if (!candidates.length) return undefined;
    const help = new vscode.SignatureHelp();
    help.signatures = candidates.map(({ member, owner }) => {
        const params = member.params.trim() ? splitParams(member.params) : [];
        const sig = new vscode.SignatureInformation(memberSignature(member, owner.decl));
        sig.parameters = params.map(p => new vscode.ParameterInformation(p));
        return sig;
    });
    const fit = help.signatures.findIndex(s => s.parameters.length > commas);
    help.activeSignature = Math.max(0, fit);
    help.activeParameter = commas;
    return help;
}

function splitParams(s: string): string[] {
    const out: string[] = [];
    let depth = 0, cur = '';
    for (const ch of s) {
        if (ch === '<') depth++;
        if (ch === '>') depth--;
        if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}
