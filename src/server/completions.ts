// Completion extras: override/implement stubs in a class body, and constructor snippets after
// `new`, one item per constructor with its parameters as placeholders.

import { CompletionItem, CompletionItemKind, InsertTextFormat, InsertTextMode, Range, TextEdit } from 'vscode-languageserver';
import { allTypes, MemberDecl, PRIMITIVES, TypeDecl, typeAt } from '../common/scanner';
import { paramNames } from './inlay';
import { Resolver } from './resolver';
import { FileEntry, SymbolIndex, TypeEntry } from './workspace';

/** Escape text for a snippet. */
function esc(s: string): string {
    return s.replace(/[$}\\]/g, m => '\\' + m);
}

/** A value a stub can return for a type. */
export function defaultValue(type: string): string {
    if (['int', 'long', 'short', 'byte', 'char'].includes(type)) return '0';
    if (type === 'float') return '0.0f';
    if (type === 'double') return '0.0';
    if (type === 'boolean') return 'false';
    return 'null';
}

/** `Point o, int[] xs` → `Point,int[]`: overloads match on parameter types. */
function paramKey(params: string): string {
    return params.split(',').map(p => p.trim().replace(/\s*[A-Za-z_$][\w$]*\s*$/, '').replace(/\b(final|local)\b\s*/g, '').replace(/\s+/g, '')).join(',');
}

/** Types whose constructors `new` can name here. */
const CONSTRUCTIBLE = new Set(['class', 'struct']);

export interface TypeVisibility {
    /** Whether a type is usable without an import, and if not, the edit that imports it. */
    importEdit(t: TypeEntry): { visible: boolean; edit?: TextEdit };
}

export class CompletionExtras {
    constructor(private index: SymbolIndex, private resolver: Resolver) { }

    /**
     * In a class body, where a member declaration starts: stubs for inherited methods not
     * overridden yet. `line` is the text from the line start to the caret.
     */
    overrides(file: FileEntry, offset: number, line: string): CompletionItem[] {
        const t = typeAt(file.decls, offset);
        if (!t || t.kind === 'interface' || offset <= t.bodyStart || offset >= t.end) return [];
        if (t.members.some(m => offset > m.start && offset < m.end) || t.types.some(x => offset > x.start && offset < x.end)) return [];
        const m = /^(\s*)((?:(?:public|protected|@Override)\s+)*)([A-Za-z_$][\w$]*)?$/.exec(line);
        if (!m) return [];
        const range = Range.create(file.doc.positionAt(offset - line.length + m[1].length), file.doc.positionAt(offset));
        const out: CompletionItem[] = [];
        for (const { member, owner, implement } of overridable(this.index, this.resolver.entryForDecl(file, t))) {
            out.push({
                label: member.name,
                labelDetails: { detail: `(${member.params})`, description: `${implement ? 'implement' : 'override'} ${owner.decl.name}` },
                kind: CompletionItemKind.Method,
                filterText: m[2] + member.name,
                sortText: (implement ? '00' : '01') + member.name,
                insertTextFormat: InsertTextFormat.Snippet,
                insertTextMode: InsertTextMode.adjustIndentation,
                textEdit: TextEdit.replace(range, stub(member, { snippet: true })),
                detail: `${implement ? 'Implement' : 'Override'} ${owner.decl.qualifiedName}.${member.name}`,
            });
        }
        return out;
    }

    /** After `new`: each constructor of each constructible type, plus primitives for arrays. */
    constructors(file: FileEntry, offset: number, vis: TypeVisibility): CompletionItem[] {
        const here = typeAt(file.decls, offset);
        const out: CompletionItem[] = [];
        const seen = new Set<string>();
        const consider = (e: TypeEntry, local: boolean) => {
            const d = e.decl;
            if (!CONSTRUCTIBLE.has(d.kind) || d.modifiers.includes('abstract') || seen.has(d.qualifiedName)) return;
            if (d.outer && !local) return;
            seen.add(d.qualifiedName);
            const { visible, edit } = local ? { visible: true, edit: undefined } : vis.importEdit(e);
            const ctors = d.members.filter(m => m.kind === 'constructor' && (local || !m.modifiers.includes('private')));
            const list = ctors.length ? ctors : [undefined];
            list.forEach((c, i) => {
                const params = c?.params ?? '';
                const names = paramNames(params).names;
                const args = names.map((n, k) => `\${${k + 1}:${esc(n)}}`).join(', ');
                out.push({
                    label: d.name,
                    labelDetails: { detail: `(${params})`, description: e.file.decls.packageName || undefined },
                    kind: CompletionItemKind.Constructor,
                    filterText: d.name,
                    sortText: `${visible ? '0' : '4'}${d.name}~${String(i).padStart(2, '0')}`,
                    insertText: `${esc(d.name)}(${args})$0`,
                    insertTextFormat: InsertTextFormat.Snippet,
                    additionalTextEdits: edit ? [edit] : undefined,
                    command: names.length ? { command: 'editor.action.triggerParameterHints', title: '' } : undefined,
                    detail: e.file.origin === 'sdk' ? 'SDK' : undefined,
                });
            });
        };
        // This file's types (nested ones included: they are in scope here), then everything else.
        for (const t of allTypes(file.decls)) consider(this.resolver.entryForDecl(file, t), isInScope(t, here));
        for (const e of this.index.visibleTypes(file)) consider(e, false);
        for (const p of PRIMITIVES) if (p !== 'void') out.push({ label: p, kind: CompletionItemKind.Keyword, sortText: '5' + p, detail: 'array' });
        return out;
    }
}

/** Inherited instance methods a type could override and has not, abstract ones flagged. */
export function overridable(index: SymbolIndex, entry: TypeEntry): { member: MemberDecl; owner: TypeEntry; implement: boolean }[] {
    const own = new Set(entry.decl.members.filter(x => x.kind === 'method').map(x => `${x.name}(${paramKey(x.params)})`));
    const out: { member: MemberDecl; owner: TypeEntry; implement: boolean }[] = [];
    const done = new Set<string>();
    for (const { member, owner } of index.membersOf(entry)) {
        if (owner === entry || member.kind !== 'method' || member.isStatic) continue;
        if (member.modifiers.some(x => x === 'private' || x === 'final')) continue;
        const key = `${member.name}(${paramKey(member.params)})`;
        if (own.has(key) || done.has(key)) continue;
        done.add(key);
        out.push({ member, owner, implement: isAbstract(member, owner) });
    }
    return out;
}

function isAbstract(m: MemberDecl, owner: TypeEntry): boolean {
    if (m.modifiers.includes('abstract')) return true;
    return owner.decl.kind === 'interface' && !m.modifiers.includes('default') && m.bodyStart === undefined;
}

/**
 * An `@Override` stub for `m`: a snippet (tab indent, caret placeholder) for completion, or
 * plain text indented by `indent` for a code action.
 */
export function stub(m: MemberDecl, opts: { snippet: true } | { snippet: false; indent: string; unit: string }): string {
    const vis = m.modifiers.includes('protected') ? 'protected' : 'public';
    if (opts.snippet) {
        const body = m.type === 'void' ? '\t$0' : `\treturn \${0:${esc(defaultValue(m.type))}};`;
        return `@Override\n${vis} ${esc(m.type)} ${esc(m.name)}(${esc(m.params)}) {\n${body}\n}`;
    }
    const { indent: i, unit: u } = opts;
    const body = m.type === 'void' ? '' : `${i}${u}return ${defaultValue(m.type)};\n`;
    return `${i}@Override\n${i}${vis} ${m.type} ${m.name}(${m.params}) {\n${body}${i}}\n`;
}

/** A nested type is usable by simple name inside its outer types. */
function isInScope(t: TypeDecl, here: TypeDecl | undefined): boolean {
    if (!t.outer) return true;
    for (let h = here; h; h = h.outer) if (h === t.outer || h === t) return true;
    return false;
}
