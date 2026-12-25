// LSP features over the structural scan: outline, workspace symbols, definition, hover,
// references, highlights, rename, completion, signature help and the Run/Debug CodeLens.

import * as path from 'path';
import {
    CodeLens, CompletionItem, CompletionItemKind, CompletionList, DocumentHighlight, DocumentSymbol, Hover,
    InsertTextFormat, Location, MarkupKind, ParameterInformation, Position, Range, RenameFile, SignatureHelp,
    SignatureInformation, SymbolInformation, SymbolKind, TextDocumentEdit, TextEdit, WorkspaceEdit,
} from 'vscode-languageserver';
import { CAPABILITY_NAMES, MANIFEST_KEYS, arrayField } from '../common/manifest';
import {
    allTypes, CONTEXTUAL_KEYWORDS, KEYWORDS, LocalVar, MemberDecl, memberAt, stripGenerics, tokenize, TypeDecl, typeAt,
} from '../common/scanner';
import { CompletionExtras } from './completions';
import { Creator } from './create';
import { ExpectedTypeRanking, paramTypeText } from './ranking';
import { isArray, isStaticMember, lineAround, Resolver, Target } from './resolver';
import { FileEntry, pathToUri, SymbolIndex, TypeEntry } from './workspace';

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

const codeBlock = (code: string) => '```superj\n' + code + '\n```\n';

function hoverMarkdown(target: Target): string {
    switch (target.kind) {
        case 'type': {
            let md = codeBlock(typeSignature(target.entry.decl));
            const d = docComment(target.entry.file.text, target.entry.decl.start);
            if (d) md += '\n' + d;
            if (target.entry.file.origin !== 'workspace') md += `\n\n*${target.entry.file.origin === 'sdk' ? 'SuperJ SDK' : 'dependency'}*`;
            return md;
        }
        case 'member': {
            let md = codeBlock(memberSignature(target.member, target.owner.decl)) + `in \`${target.owner.decl.qualifiedName}\``;
            const d = docComment(target.owner.file.text, target.member.start);
            if (d) md += '\n\n' + d;
            return md;
        }
        case 'local':
            return codeBlock(`${target.local.type} ${target.local.name}`) + (target.local.isParam ? 'parameter' : 'local variable');
        case 'package':
            return codeBlock(`package ${target.name}`);
    }
}

const TYPE_KIND: Record<string, SymbolKind> = {
    class: SymbolKind.Class, interface: SymbolKind.Interface, enum: SymbolKind.Enum, struct: SymbolKind.Struct,
};

const MEMBER_KIND: Record<string, SymbolKind> = {
    method: SymbolKind.Method, constructor: SymbolKind.Constructor, field: SymbolKind.Field, enumConstant: SymbolKind.EnumMember,
};

const COMPLETION_TYPE_KIND: Record<string, CompletionItemKind> = {
    class: CompletionItemKind.Class, interface: CompletionItemKind.Interface,
    enum: CompletionItemKind.Enum, struct: CompletionItemKind.Struct,
};

const COMPLETION_MEMBER_KIND: Record<string, CompletionItemKind> = {
    method: CompletionItemKind.Method, constructor: CompletionItemKind.Constructor,
    field: CompletionItemKind.Field, enumConstant: CompletionItemKind.EnumMember,
};

const ANNOTATIONS = ['Override', 'Test', 'Ignore', 'VisibleForTesting', 'NoBoundsCheck', 'NoWarn', 'Scratch', 'Writes', 'NoRetain', 'NoAllocEscape', 'AllocatesPerCall'];

function fuzzy(name: string, q: string) {
    if (!q) return true;
    const n = name.toLowerCase();
    let i = 0;
    for (const ch of n) if (ch === q[i]) i++;
    return i === q.length;
}

function rangeOf(f: FileEntry, start: number, end: number): Range {
    return Range.create(f.doc.positionAt(start), f.doc.positionAt(end));
}

function containsRange(outer: Range, inner: Range): boolean {
    const le = (a: Position, b: Position) => a.line < b.line || (a.line === b.line && a.character <= b.character);
    return le(outer.start, inner.start) && le(inner.end, outer.end);
}

function sameLocation(a: Location, b: Location): boolean {
    return a.uri === b.uri && a.range.start.line === b.range.start.line && a.range.start.character === b.range.start.character
        && a.range.end.line === b.range.end.line && a.range.end.character === b.range.end.character;
}

export class RenameError extends Error { }

// ---------------------------------------------------------------------------------------------

export class Features {
    readonly resolver: Resolver;
    private extras: CompletionExtras;
    private creator: Creator;
    private ranking: ExpectedTypeRanking;

    constructor(private index: SymbolIndex) {
        this.resolver = new Resolver(index);
        this.extras = new CompletionExtras(index, this.resolver);
        this.creator = new Creator(index, this.resolver);
        this.ranking = new ExpectedTypeRanking(index);
    }

    /** The type the code expects at the caret, if it can be told. */
    expectedType(file: FileEntry, offset: number): string | undefined {
        return this.creator.expectedAt(file, offset, () => {
            const h = this.signatureHelp(file, offset);
            const sig = h?.signatures[h.activeSignature ?? 0];
            const params = sig?.parameters ?? [];
            if (!params.length) return undefined;
            const n = h!.activeParameter ?? 0;
            const p = params[Math.min(n, params.length - 1)].label;
            const type = typeof p === 'string' ? paramTypeText(p) : undefined;
            // Past the last parameter only a varargs one still takes arguments.
            if (n >= params.length && !type?.endsWith('...')) return undefined;
            return type?.replace(/\.\.\.$/, '');
        });
    }

    private ranked<T extends CompletionItem[] | CompletionList>(result: T, file: FileEntry, offset: number): T {
        const items = Array.isArray(result) ? result : result.items;
        this.ranking.rank(items, this.expectedType(file, offset), file, offset);
        return result;
    }

    documentSymbols(file: FileEntry): DocumentSymbol[] {
        const conv = (t: TypeDecl): DocumentSymbol => {
            const sel = rangeOf(file, t.nameStart, t.nameStart + t.name.length);
            const kids: DocumentSymbol[] = t.members.map(m => {
                const msel = rangeOf(file, m.nameStart, m.nameStart + m.name.length);
                const full = rangeOf(file, m.start, Math.max(m.end, m.nameStart + m.name.length));
                const detail = m.kind === 'method' ? `(${m.params}) : ${m.type}` :
                    m.kind === 'constructor' ? `(${m.params})` : m.kind === 'field' ? m.type : '';
                return DocumentSymbol.create(m.name, detail, MEMBER_KIND[m.kind], containsRange(full, msel) ? full : msel, msel);
            });
            kids.push(...t.types.map(conv));
            kids.sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
            return DocumentSymbol.create(t.name, t.kind, TYPE_KIND[t.kind], rangeOf(file, t.start, t.end), sel, kids);
        };
        return file.decls.types.map(conv);
    }

    workspaceSymbols(query: string): SymbolInformation[] {
        const q = query.toLowerCase();
        const out: SymbolInformation[] = [];
        for (const f of this.index.allFiles()) {
            if (f.origin === 'sdk' && q.length < 2) continue;
            for (const t of allTypes(f.decls)) {
                if (fuzzy(t.name, q)) out.push(SymbolInformation.create(t.name, TYPE_KIND[t.kind], this.index.location(f, t.nameStart, t.name.length).range, f.uri, f.decls.packageName));
                for (const m of t.members) {
                    if (m.kind === 'constructor') continue;
                    if (fuzzy(m.name, q)) out.push(SymbolInformation.create(m.name, MEMBER_KIND[m.kind], this.index.location(f, m.nameStart, m.name.length).range, f.uri, t.name));
                }
            }
            if (out.length > 2000) break;
        }
        return out;
    }

    definition(file: FileEntry, offset: number): Location | undefined {
        const r = this.resolver.resolveAt(file, offset);
        return r ? this.resolver.location(r.target) : undefined;
    }

    hover(file: FileEntry, offset: number): Hover | undefined {
        const r = this.resolver.resolveAt(file, offset);
        if (!r) return undefined;
        return { contents: { kind: MarkupKind.Markdown, value: hoverMarkdown(r.target) }, range: rangeOf(file, r.word.start, r.word.end) };
    }

    references(file: FileEntry, offset: number, includeDeclaration: boolean): Location[] {
        const r = this.resolver.resolveAt(file, offset);
        return r ? this.findReferences(r.target, includeDeclaration) : [];
    }

    /**
     * Go to Implementation: for a type, every type that extends or implements it (directly or
     * not); for a method, its overrides in those types.
     */
    implementations(file: FileEntry, offset: number): Location[] {
        const r = this.resolver.resolveAt(file, offset);
        if (!r) return [];
        const base = r.target.kind === 'type' ? r.target.entry : r.target.kind === 'member' ? r.target.owner : undefined;
        if (!base) return [];
        const subs = this.subtypes(base);
        if (r.target.kind !== 'member') return subs.map(t => this.index.location(t.file, t.decl.nameStart, t.decl.name.length));
        const m = r.target.member;
        if (m.kind !== 'method') return [];
        const sig = paramTypes(m.params);
        const out: Location[] = [];
        for (const t of subs) {
            const o = t.decl.members.find(x => x.kind === 'method' && x.name === m.name && paramTypes(x.params) === sig);
            if (o) out.push(this.index.location(t.file, o.nameStart, o.name.length));
        }
        return out;
    }

    /** Types that have `base` among their supertypes. */
    private subtypes(base: TypeEntry): TypeEntry[] {
        const q = base.decl.qualifiedName;
        return this.index.allTypes().filter(t => t.decl.qualifiedName !== q && this.index.supertypes(t).some(s => s.decl.qualifiedName === q));
    }

    /** Go to Type Definition: the declaration of a variable's, field's or method's type. */
    typeDefinition(file: FileEntry, offset: number): Location | undefined {
        const r = this.resolver.resolveAt(file, offset);
        if (!r) return undefined;
        let entry: TypeEntry | undefined;
        const elem = (t: string) => t.replace(/(\[[^\]]*\]|\.\.\.)+$/, '');
        switch (r.target.kind) {
            case 'type': entry = r.target.entry; break;
            case 'local': entry = this.index.resolveType(elem(r.target.local.type), file.decls, typeAt(file.decls, offset)); break;
            case 'member': {
                const { member, owner } = r.target;
                entry = member.kind === 'enumConstant' ? owner : this.index.resolveType(elem(member.type), owner.file.decls, owner.decl);
                break;
            }
        }
        return entry ? this.index.location(entry.file, entry.decl.nameStart, entry.decl.name.length) : undefined;
    }

    highlights(file: FileEntry, offset: number): DocumentHighlight[] {
        const r = this.resolver.resolveAt(file, offset);
        if (!r) return [];
        return this.findReferences(r.target, true, file).map(l => DocumentHighlight.create(l.range));
    }

    /** The range to rename, or a RenameError explaining why it cannot be. */
    prepareRename(file: FileEntry, offset: number): Range {
        const r = this.resolver.resolveAt(file, offset);
        if (!r || r.target.kind === 'package') throw new RenameError('This element cannot be renamed.');
        const d = this.resolver.declaration(r.target);
        if (!d || d.file.origin !== 'workspace') throw new RenameError('Only declarations in this workspace can be renamed.');
        return rangeOf(file, r.word.start, r.word.end);
    }

    /**
     * `fileRenameEdits`: the client asks for will-rename edits before renaming a file. Renaming
     * a type named after its file is then just the file rename: its will-rename edits rename the
     * type everywhere, against the text as it is. (Text edits sent alongside would be applied
     * either twice or, after the rename, to a path that no longer exists.)
     */
    rename(file: FileEntry, offset: number, newName: string, fileRenameEdits = false): WorkspaceEdit | undefined {
        this.prepareRename(file, offset);
        const r = this.resolver.resolveAt(file, offset)!;
        if (fileRenameEdits && r.target.kind === 'type') {
            const e = r.target.entry;
            if (!e.decl.outer && path.basename(e.file.fsPath) === `${e.decl.name}.sj`) {
                return { documentChanges: [RenameFile.create(e.file.uri, pathToUri(path.join(path.dirname(e.file.fsPath), `${newName}.sj`)))] };
            }
        }
        const byUri = new Map<string, TextEdit[]>();
        for (const l of this.findReferences(r.target, true)) {
            const list = byUri.get(l.uri) ?? [];
            list.push(TextEdit.replace(l.range, newName));
            byUri.set(l.uri, list);
        }
        const changes: (TextDocumentEdit | RenameFile)[] = [...byUri].map(([uri, edits]) =>
            TextDocumentEdit.create({ uri, version: null }, edits));
        if (r.target.kind === 'type') {
            // Renaming a top-level type: rename its file too, as SuperJ expects Name.sj.
            const e = r.target.entry;
            if (!e.decl.outer && path.basename(e.file.fsPath) === `${e.decl.name}.sj`) {
                changes.push(RenameFile.create(e.file.uri, pathToUri(path.join(path.dirname(e.file.fsPath), `${newName}.sj`))));
            }
        }
        return { documentChanges: changes };
    }

    /** Identifier occurrences that resolve to the same declaration. */
    findReferences(target: Target, includeDecl: boolean, only?: FileEntry): Location[] {
        const decl = this.resolver.location(target);
        const name = target.kind === 'type' ? target.entry.decl.name :
            target.kind === 'member' ? target.member.name :
                target.kind === 'local' ? target.local.name : undefined;
        if (!name || !decl) return [];
        const out: Location[] = [];
        // A class's constructors carry its name: renaming the class renames them too. They are
        // declarations, so only listed when declarations are.
        if (target.kind === 'type' && includeDecl) {
            const e = target.entry;
            if (e.file.origin === 'workspace' && (!only || only.uri === e.file.uri)) {
                for (const m of e.decl.members) {
                    if (m.kind === 'constructor' && m.name === name) out.push(this.index.location(e.file, m.nameStart, name.length));
                }
            }
        }
        const files = only ? [only] : target.kind === 'local' ? [target.file] : this.index.allFiles().filter(f => f.origin === 'workspace');
        for (const f of files) {
            if (!f.text.includes(name)) continue;
            for (const t of tokenize(f.text)) {
                if (t.text !== name || t.kind !== 'ident') continue;
                const loc = this.index.location(f, t.start, name.length);
                if (sameLocation(loc, decl)) { if (includeDecl) out.push(loc); continue; }
                const r = this.resolver.resolveAt(f, t.start);
                const rl = r && this.resolver.location(r.target);
                if (rl && sameLocation(rl, decl)) out.push(loc);
            }
        }
        return out;
    }

    // -----------------------------------------------------------------------------------------
    // Completion

    completion(file: FileEntry, offset: number): CompletionItem[] | CompletionList {
        const lineInfo = lineAround(file.text, offset);
        const line = lineInfo.text.slice(0, offset - lineInfo.start);

        if (inCommentOrString(file.text, offset)) return [];

        const imp = /^\s*import\s+(?:static\s+)?([\w.]*)$/.exec(line);
        if (imp) return this.importCompletions(file, imp[1]);
        if (/^\s*package\s+[\w.]*$/.test(line)) return this.index.packages().map(p => ({ label: p, kind: CompletionItemKind.Module }));

        // `new Po|`: constructors, with their parameters as snippet placeholders.
        if (/\bnew\s+[A-Za-z_$]?[\w$]*$/.test(line) && !/\.\s*[\w$]*$/.test(line)) {
            return this.ranked(CompletionList.create(this.extras.constructors(file, offset, { importEdit: t => this.importEdit(file, t) }), false), file, offset);
        }

        if (/@\w*$/.test(line)) {
            return ANNOTATIONS.map(a => ({ label: a, kind: CompletionItemKind.Keyword, detail: 'annotation' }));
        }

        // Member access: `<expr>.<prefix>`
        const dot = /\.\s*([A-Za-z_$][\w$]*)?$/.exec(line);
        if (dot) {
            const dotOffset = offset - dot[0].length;
            const toks = tokenize(file.text, Math.max(0, dotOffset - 4000), dotOffset);
            const recv = this.resolver.resolveChain(file, toks, toks.length, offset);
            if (recv) return this.ranked(this.memberCompletions(recv.entry, recv.isStatic, recv.text, file, offset), file, offset);
            // Package prefix (a.b.) or unknown receiver: packages/classes, then every member name.
            const q = /([\w.]+)\.\s*[\w$]*$/.exec(line)?.[1];
            const pkgItems = q ? this.packageMembers(file, q) : [];
            if (pkgItems.length) return pkgItems;
            return this.anyMemberNames();
        }
        const scope = this.scopeCompletions(file, offset);
        // Where a member declaration starts in a class body: override/implement stubs too.
        scope.items.unshift(...this.extras.overrides(file, offset, line));
        return this.ranked(scope, file, offset);
    }

    /** `int n = |`: the caret is in n's own initializer, where n cannot be used yet. */
    private inOwnInitializer(file: FileEntry, l: LocalVar, offset: number): boolean {
        if (l.isParam || l.offset >= offset) return false;
        const between = file.text.slice(l.offset, offset);
        if (!/^[\w$]+\s*=/.test(between)) return false;
        // Still the same declarator: no statement end, block, or next declarator in between.
        let depth = 0;
        for (const ch of between) {
            if (ch === '(' || ch === '[' || ch === '{') depth++;
            else if (ch === ')' || ch === ']' || ch === '}') depth--;
            else if (depth <= 0 && (ch === ';' || ch === ',')) return false;
        }
        return depth >= 0;
    }

    /** Whether a type is usable here without an import, and if not, the import to add. */
    importEdit(file: FileEntry, t: TypeEntry): { visible: boolean; edit?: TextEdit } {
        const pkg = t.file.decls.packageName;
        const key = t.decl.qualifiedName;
        const imported = new Set(file.decls.imports.filter(i => !i.isWildcard).map(i => i.name));
        const wild = new Set(file.decls.imports.filter(i => i.isWildcard).map(i => i.name));
        const visible = !pkg || pkg === file.decls.packageName || pkg === 'sj.lang' || imported.has(key) || wild.has(pkg);
        if (visible) return { visible };
        // Another type of that name is imported already: importing this one would clash.
        if ([...imported].some(i => i.endsWith('.' + t.decl.name))) return { visible };
        const at = importInsertPosition(file);
        return { visible, edit: TextEdit.insert(at.pos, `${at.prefix}import ${key};${at.suffix}`) };
    }

    private importCompletions(file: FileEntry, typed: string): CompletionItem[] {
        const base = typed.includes('.') ? typed.slice(0, typed.lastIndexOf('.')) : '';
        const out = new Map<string, CompletionItem>();
        for (const p of this.index.packages()) {
            if (base && !p.startsWith(base + '.')) continue;
            const rest = base ? p.slice(base.length + 1) : p;
            const seg = rest.split('.')[0];
            if (seg && !out.has(seg)) out.set(seg, { label: seg, kind: CompletionItemKind.Module });
        }
        if (base) {
            for (const t of this.index.visibleTypes(file)) {
                if (t.decl.outer || t.file.decls.packageName !== base) continue;
                out.set(t.decl.name, { label: t.decl.name, kind: COMPLETION_TYPE_KIND[t.decl.kind], detail: t.decl.qualifiedName });
            }
            out.set('*', { label: '*', kind: CompletionItemKind.Module });
        }
        return [...out.values()];
    }

    private packageMembers(file: FileEntry, q: string): CompletionItem[] {
        const out: CompletionItem[] = [];
        const seen = new Set<string>();
        for (const p of this.index.packages()) {
            if (!p.startsWith(q + '.')) continue;
            const seg = p.slice(q.length + 1).split('.')[0];
            if (!seen.has(seg)) { seen.add(seg); out.push({ label: seg, kind: CompletionItemKind.Module }); }
        }
        for (const t of this.index.visibleTypes(file)) {
            if (t.decl.outer || t.file.decls.packageName !== q) continue;
            out.push({ label: t.decl.name, kind: COMPLETION_TYPE_KIND[t.decl.kind], detail: t.decl.qualifiedName });
        }
        return out;
    }

    private memberCompletions(entry: TypeEntry | undefined, isStatic: boolean, typeText: string, file: FileEntry, offset: number): CompletionItem[] {
        if (isArray(typeText)) return [{ label: 'length', kind: CompletionItemKind.Field, detail: 'int' }];
        const out: CompletionItem[] = [];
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
            for (const t of entry.decl.types) out.push({ label: t.name, kind: COMPLETION_TYPE_KIND[t.kind], detail: t.qualifiedName });
            if (entry.decl.kind === 'class' || entry.decl.kind === 'enum') out.push({ label: 'class', kind: CompletionItemKind.Keyword });
        }
        return out;
    }

    private memberItem(m: MemberDecl, owner: TypeEntry, seen?: Set<string>): CompletionItem {
        const isMethod = m.kind === 'method';
        const c: CompletionItem = {
            label: m.name,
            labelDetails: {
                detail: isMethod ? `(${m.params})` : undefined,
                description: isMethod ? m.type : m.kind === 'enumConstant' ? owner.decl.name : m.type,
            },
            kind: COMPLETION_MEMBER_KIND[m.kind],
            filterText: m.name,
            sortText: (owner.decl.kind === 'class' && owner.decl.qualifiedName === 'sj.lang.Object' ? '2' : '1') + m.name,
            documentation: {
                kind: MarkupKind.Markdown,
                value: codeBlock(memberSignature(m, owner.decl)) + `in \`${owner.decl.qualifiedName}\``,
            },
        };
        if (isMethod) {
            const hasParams = !!m.params.trim();
            c.insertText = hasParams ? `${m.name}($0)` : `${m.name}()`;
            c.insertTextFormat = InsertTextFormat.Snippet;
            if (hasParams) c.command = { command: 'editor.action.triggerParameterHints', title: '' };
            if (seen) {
                // Overloads: show each, but only one is preselected.
                if (seen.has(m.name)) c.sortText += '~';
                seen.add(m.name);
            }
        }
        return c;
    }

    private anyMemberNames(): CompletionItem[] {
        const out = new Map<string, CompletionItem>();
        for (const t of this.index.allTypes()) {
            for (const m of t.decl.members) {
                if (m.kind === 'constructor' || out.has(m.name)) continue;
                out.set(m.name, { label: m.name, kind: COMPLETION_MEMBER_KIND[m.kind], sortText: '9' + m.name });
            }
        }
        return [...out.values()];
    }

    private scopeCompletions(file: FileEntry, offset: number): CompletionList {
        const out: CompletionItem[] = [];
        const seen = new Set<string>();
        // Locals and parameters (nearest first).
        for (const l of this.resolver.locals(file, offset).reverse()) {
            if (seen.has(l.name) || this.inOwnInitializer(file, l, offset)) continue;
            seen.add(l.name);
            out.push({ label: l.name, labelDetails: { description: l.type }, kind: CompletionItemKind.Variable, sortText: '0' + l.name });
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
                // Object's members (equals, hashCode, …) after the class's own.
                c.sortText = (owner.decl.qualifiedName === 'sj.lang.Object' ? '2' : '1') + m.name;
                out.push(c);
            }
        }
        // Statics brought in by `import static`: named imports first, as they shadow on-demand ones.
        const statics = file.decls.imports.filter(i => i.isStatic).sort((a, b) => Number(a.isWildcard) - Number(b.isWildcard));
        for (const i of statics) {
            const member = i.isWildcard ? undefined : i.name.slice(i.name.lastIndexOf('.') + 1);
            const owner = this.index.byQualifiedName(i.isWildcard ? i.name : i.name.slice(0, i.name.lastIndexOf('.')));
            if (!owner) continue;
            for (const x of this.index.membersOf(owner)) {
                if (seen.has(x.member.name) || (member && x.member.name !== member) || x.member.kind === 'constructor' || !isStaticMember(x)) continue;
                seen.add(x.member.name);
                const c = this.memberItem(x.member, x.owner);
                c.sortText = '1' + x.member.name;
                out.push(c);
            }
        }
        // Keywords.
        for (const k of [...KEYWORDS, ...CONTEXTUAL_KEYWORDS]) {
            if (seen.has(k)) continue;
            out.push({ label: k, kind: CompletionItemKind.Keyword, sortText: '3' + k });
        }
        // Types, with auto-import.
        const names = new Set<string>();
        for (const t of this.index.visibleTypes(file)) {
            if (t.decl.outer) continue;
            const pkg = t.file.decls.packageName;
            const key = t.decl.qualifiedName;
            if (names.has(key)) continue;
            names.add(key);
            const { visible, edit } = this.importEdit(file, t);
            const c: CompletionItem = {
                label: t.decl.name,
                labelDetails: { description: pkg || undefined },
                kind: COMPLETION_TYPE_KIND[t.decl.kind],
                filterText: t.decl.name,
                sortText: (visible ? '2' : '4') + t.decl.name,
                detail: t.file.origin === 'sdk' ? 'SDK' : undefined,
            };
            if (edit) c.additionalTextEdits = [edit];
            out.push(c);
        }
        for (const t of allTypes(file.decls)) {
            if (names.has(t.qualifiedName)) continue;
            out.push({ label: t.name, kind: COMPLETION_TYPE_KIND[t.kind] });
        }
        return CompletionList.create(out, false);
    }

    // -----------------------------------------------------------------------------------------
    // Signature help

    signatureHelp(file: FileEntry, offset: number): SignatureHelp | undefined {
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
            const e = this.index.resolveType(nameTok.text, file.decls, from);
            if (e) candidates = e.decl.members.filter(m => m.kind === 'constructor').map(member => ({ member, owner: e }));
        } else if (toks[i - 2]?.text === '.') {
            const recv = this.resolver.resolveChain(file, toks, i - 2, offset);
            if (recv?.entry) candidates = this.index.membersOf(recv.entry).filter(x => x.member.name === nameTok.text && x.member.kind === 'method');
        } else {
            for (let t = from; t; t = t.outer) {
                candidates = this.index.membersOf(this.resolver.entryForDecl(file, t)).filter(x => x.member.name === nameTok.text && x.member.kind === 'method');
                if (candidates.length) break;
            }
        }
        if (!candidates.length) return undefined;
        const signatures = candidates.map(({ member, owner }) => {
            const params = member.params.trim() ? splitParams(member.params) : [];
            return SignatureInformation.create(memberSignature(member, owner.decl), undefined, ...params.map(p => ParameterInformation.create(p)));
        });
        const fit = signatures.findIndex(s => (s.parameters?.length ?? 0) > commas);
        return { signatures, activeSignature: Math.max(0, fit), activeParameter: commas };
    }

    // -----------------------------------------------------------------------------------------
    // CodeLens: ▶ Run | Debug above each main (the run line marker). The commands are the
    // extension's; other editors can ignore them.

    /**
     * Run/Debug above `main`, and (with `counts`) reference and implementation counts above
     * types and methods. Counts are filled in by `resolveCodeLens`, for the lenses on screen.
     */
    codeLenses(file: FileEntry, counts = false): CodeLens[] {
        const out: CodeLens[] = [];
        if (counts && file.origin === 'workspace') {
            for (const t of allTypes(file.decls)) {
                const at = (offset: number, n: number) => rangeOf(file, offset, offset + n);
                const abstractType = t.kind === 'interface' || t.modifiers.includes('abstract');
                out.push(CodeLens.create(at(t.nameStart, t.name.length), { uri: file.uri, offset: t.nameStart, kind: 'references' } satisfies LensData));
                if (abstractType) out.push(CodeLens.create(at(t.nameStart, t.name.length), { uri: file.uri, offset: t.nameStart, kind: 'implementations' } satisfies LensData));
                for (const m of t.members) {
                    if (m.kind !== 'method') continue;
                    out.push(CodeLens.create(at(m.nameStart, m.name.length), { uri: file.uri, offset: m.nameStart, kind: 'references' } satisfies LensData));
                    const abstract = m.modifiers.includes('abstract') || (t.kind === 'interface' && m.bodyStart === undefined && !m.isStatic);
                    if (abstract) out.push(CodeLens.create(at(m.nameStart, m.name.length), { uri: file.uri, offset: m.nameStart, kind: 'implementations' } satisfies LensData));
                }
            }
        }
        for (const t of allTypes(file.decls)) {
            if (t.outer) continue;
            const m = t.members.find(m => m.kind === 'method' && m.name === 'main' && m.isStatic && m.type === 'void');
            if (!m) continue;
            const r = rangeOf(file, m.nameStart, m.nameStart + 4);
            out.push(CodeLens.create(r, undefined));
            out[out.length - 1].command = { title: '$(play) Run', command: 'superj.run', arguments: [file.uri, t.qualifiedName] };
            out.push(CodeLens.create(r, undefined));
            out[out.length - 1].command = { title: '$(debug-alt) Debug', command: 'superj.debug', arguments: [file.uri, t.qualifiedName] };
        }
        return out;
    }

    /** Fill in a count lens: "3 references", "2 implementations". */
    resolveCodeLens(lens: CodeLens): CodeLens {
        const d = lens.data as LensData | undefined;
        const file = d && this.index.fileFor(d.uri);
        if (!d || !file) return lens;
        let locs: Location[] = [];
        if (d.kind === 'implementations') locs = this.implementations(file, d.offset);
        else {
            const r = this.resolver.resolveAt(file, d.offset);
            if (r) locs = this.findReferences(r.target, false);
        }
        const n = locs.length;
        const noun = d.kind === 'implementations' ? (n === 1 ? 'implementation' : 'implementations') : (n === 1 ? 'reference' : 'references');
        lens.command = n
            ? { title: `${n} ${noun}`, command: 'superj.showReferences', arguments: [d.uri, lens.range.start, locs] }
            : { title: `0 ${noun}`, command: '' };
        return lens;
    }
}

/** What a count lens counts, at which declaration. */
interface LensData { uri: string; offset: number; kind: 'references' | 'implementations' }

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

/** A parameter list's types only (`int a, String[] b` → `int,String[]`), for matching overrides. */
export function paramTypes(params: string): string {
    const out: string[] = [];
    let depth = 0, cur = '';
    const flush = () => {
        const p = cur.trim().replace(/@\w+/g, '').replace(/\b(final|local)\b/g, '').trim();
        if (p) out.push(stripGenerics(p.replace(/\s*[\w$]+\s*((\[\s*\])*)\s*$/, '$1')).replace(/\.\.\.$/, '[]'));
        cur = '';
    };
    for (const ch of params) {
        if (ch === '<') depth++;
        if (ch === '>') depth--;
        if (ch === ',' && depth === 0) { flush(); continue; }
        cur += ch;
    }
    flush();
    return out.join(',');
}

export function importInsertPosition(file: FileEntry): { pos: Position; prefix: string; suffix: string } {
    const imports = file.decls.imports;
    if (imports.length) {
        const line = file.doc.positionAt(imports[imports.length - 1].end).line;
        return { pos: Position.create(line + 1, 0), prefix: '', suffix: '\n' };
    }
    const m = /^\s*package\s+[\w.]+\s*;[^\n]*\n?/m.exec(file.text);
    if (m) {
        const line = file.doc.positionAt(m.index + m[0].length - 1).line;
        return { pos: Position.create(line + 1, 0), prefix: '\n', suffix: '\n' };
    }
    // After a leading `// UNIT` marker / header comments.
    const lines = file.text.split('\n');
    let line = 0;
    while (line < lines.length && /^\s*\/\//.test(lines[line])) line++;
    return { pos: Position.create(line, 0), prefix: '', suffix: '\n' + (line > 0 ? '' : '\n') };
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
// Build.sj: manifest-key and capability completion.

export function manifestCompletion(text: string, offset: number): CompletionItem[] | undefined {
    const ln = lineAround(text, offset);
    const line = ln.text.slice(0, offset - ln.start);
    const caps = arrayField(text, 'capabilities');
    if (caps && offset > caps.open && offset <= caps.close) {
        // Only inside a grants string (odd index), which is the one after a key.
        const inStr = caps.items.findIndex(s => offset > s.start && offset < s.end);
        if (inStr % 2 === 1 || (inStr < 0 && /"[^"]*$/.test(line))) {
            return CAPABILITY_NAMES.map(c => ({ label: c, kind: CompletionItemKind.EnumMember }));
        }
    }
    if (/^\s*(static\s+final\s+[\w\[\]]+\s+)?\w*$/.test(line)) {
        return MANIFEST_KEYS.map(([k, t, doc]) => {
            const value = t === 'String[]' ? '{ $0 }' : t === 'String' ? '"$0"' : '$0';
            return {
                label: k,
                labelDetails: { description: t },
                kind: CompletionItemKind.Property,
                documentation: doc,
                insertText: /static\s+final/.test(line) ? `${k} = ${value};` : `static final ${t} ${k} = ${value};`,
                insertTextFormat: InsertTextFormat.Snippet,
            };
        });
    }
    return undefined;
}
