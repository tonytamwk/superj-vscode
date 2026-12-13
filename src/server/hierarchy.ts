// Type hierarchy (supertypes / subtypes) and call hierarchy (incoming / outgoing calls), over
// the symbol index. Calls are found the way references are: by resolving each identifier, so
// overloads are matched by name and, for constructors, by argument count.

import {
    CallHierarchyIncomingCall, CallHierarchyItem, CallHierarchyOutgoingCall, Range, SymbolKind, TypeHierarchyItem,
} from 'vscode-languageserver';
import { MemberDecl, memberAt, Token, tokenize, TypeDecl, typeAt } from '../common/scanner';
import { Resolver } from './resolver';
import { FileEntry, SymbolIndex, TypeEntry } from './workspace';

/** What an item carries so the follow-up request can find its declaration again. */
interface ItemData { uri: string; qualifiedName: string; name?: string; params?: string; nameStart: number }

const TYPE_KIND: Record<string, SymbolKind> = {
    class: SymbolKind.Class, interface: SymbolKind.Interface, enum: SymbolKind.Enum, struct: SymbolKind.Struct,
};

function rangeOf(f: FileEntry, a: number, b: number): Range {
    return Range.create(f.doc.positionAt(a), f.doc.positionAt(b));
}

/** Arguments in the call whose `(` is at `open`: the count of top-level comma-separated parts. */
function argCount(toks: Token[], open: number): number {
    let depth = 0, n = 0, any = false;
    for (let k = open + 1; k < toks.length; k++) {
        const x = toks[k].text;
        if (x === '(' || x === '[' || x === '{') depth++;
        else if (x === ')' || x === ']' || x === '}') { if (depth-- === 0) break; }
        else if (x === ',' && depth === 0) n++;
        any = true;
    }
    return any ? n + 1 : 0;
}

function paramCount(params: string): number {
    if (!params.trim()) return 0;
    let depth = 0, n = 1;
    for (const ch of params) {
        if (ch === '<') depth++;
        else if (ch === '>') depth--;
        else if (ch === ',' && depth === 0) n++;
    }
    return n;
}

export class Hierarchy {
    constructor(private index: SymbolIndex, private resolver: Resolver) { }

    // -----------------------------------------------------------------------------------------
    // Type hierarchy

    typeItem(e: TypeEntry): TypeHierarchyItem {
        const d = e.decl;
        return {
            name: d.name,
            kind: TYPE_KIND[d.kind],
            detail: e.file.decls.packageName || undefined,
            uri: e.file.uri,
            range: rangeOf(e.file, d.start, d.end),
            selectionRange: rangeOf(e.file, d.nameStart, d.nameStart + d.name.length),
            data: { uri: e.file.uri, qualifiedName: d.qualifiedName, nameStart: d.nameStart } satisfies ItemData,
        };
    }

    /** The type named at `offset`, or else the type the offset is in. */
    prepareType(file: FileEntry, offset: number): TypeHierarchyItem[] {
        const r = this.resolver.resolveAt(file, offset);
        if (r?.target.kind === 'type') return [this.typeItem(r.target.entry)];
        const t = typeAt(file.decls, offset);
        return t ? [this.typeItem(this.resolver.entryForDecl(file, t))] : [];
    }

    private typeFromItem(item: TypeHierarchyItem): TypeEntry | undefined {
        const d = item.data as ItemData | undefined;
        return d ? this.index.byQualifiedName(d.qualifiedName) : undefined;
    }

    /** Direct supertypes: what the type extends and implements. */
    supertypes(item: TypeHierarchyItem): TypeHierarchyItem[] {
        const e = this.typeFromItem(item);
        if (!e) return [];
        const out: TypeEntry[] = [];
        for (const s of [...e.decl.extendsTypes, ...e.decl.implementsTypes]) {
            const r = this.index.resolveType(s, e.file.decls, e.decl.outer);
            if (r) out.push(r);
        }
        if (e.decl.kind === 'class' && !e.decl.extendsTypes.length && e.decl.qualifiedName !== 'sj.lang.Object') {
            const obj = this.index.byQualifiedName('sj.lang.Object');
            if (obj) out.push(obj);
        }
        return out.map(t => this.typeItem(t));
    }

    /** Direct subtypes: types that name this one in their extends or implements clause. */
    subtypes(item: TypeHierarchyItem): TypeHierarchyItem[] {
        const e = this.typeFromItem(item);
        if (!e) return [];
        const q = e.decl.qualifiedName;
        const out: TypeHierarchyItem[] = [];
        for (const t of this.index.allTypes()) {
            const direct = [...t.decl.extendsTypes, ...t.decl.implementsTypes]
                .some(s => this.index.resolveType(s, t.file.decls, t.decl.outer)?.decl.qualifiedName === q);
            if (direct) out.push(this.typeItem(t));
        }
        return out;
    }

    // -----------------------------------------------------------------------------------------
    // Call hierarchy

    callItem(m: MemberDecl, owner: TypeEntry): CallHierarchyItem {
        return {
            name: m.kind === 'constructor' ? `${owner.decl.name}(${m.params})` : `${m.name}(${m.params})`,
            kind: m.kind === 'constructor' ? SymbolKind.Constructor : SymbolKind.Method,
            detail: owner.decl.qualifiedName,
            uri: owner.file.uri,
            range: rangeOf(owner.file, m.start, Math.max(m.end, m.nameStart + m.name.length)),
            selectionRange: rangeOf(owner.file, m.nameStart, m.nameStart + m.name.length),
            data: { uri: owner.file.uri, qualifiedName: owner.decl.qualifiedName, name: m.name, params: m.params, nameStart: m.nameStart } satisfies ItemData,
        };
    }

    /** A call site outside any method (a field initializer): the type stands in as the caller. */
    private typeCallItem(t: TypeDecl, file: FileEntry): CallHierarchyItem {
        const i = this.typeItem(this.resolver.entryForDecl(file, t));
        return { ...i, kind: TYPE_KIND[t.kind] };
    }

    /** The method or constructor named at `offset` (a call or its declaration). */
    prepareCall(file: FileEntry, offset: number): CallHierarchyItem[] {
        return this.resolver.cached(() => {
            const r = this.resolver.resolveAt(file, offset);
            if (r?.target.kind === 'member' && (r.target.member.kind === 'method' || r.target.member.kind === 'constructor')) {
                return [this.callItem(r.target.member, r.target.owner)];
            }
            // `new Point(…)`: the constructor that call binds to.
            if (r?.target.kind === 'type') {
                const toks = tokenize(file.text, Math.max(0, r.word.start - 200), Math.min(file.text.length, r.word.end + 4000));
                const i = toks.findIndex(t => t.start === r.word.start);
                if (toks[i - 1]?.text === 'new' && toks[i + 1]?.text === '(') {
                    const ctor = this.constructorFor(r.target.entry, argCount(toks, i + 1));
                    if (ctor) return [this.callItem(ctor, r.target.entry)];
                }
            }
            return [];
        });
    }

    private constructorFor(e: TypeEntry, args: number): MemberDecl | undefined {
        const ctors = e.decl.members.filter(m => m.kind === 'constructor');
        return ctors.find(c => paramCount(c.params) === args) ?? (ctors.length === 1 ? ctors[0] : undefined);
    }

    private memberFromItem(item: CallHierarchyItem): { member: MemberDecl; owner: TypeEntry } | undefined {
        const d = item.data as ItemData | undefined;
        if (!d) return undefined;
        const owner = this.index.byQualifiedName(d.qualifiedName);
        if (!owner) return undefined;
        const ms = owner.decl.members.filter(m => (m.kind === 'method' || m.kind === 'constructor') && m.name === d.name);
        const member = ms.find(m => m.nameStart === d.nameStart) ?? ms.find(m => m.params === d.params) ?? ms[0];
        return member ? { member, owner } : undefined;
    }

    /** Who calls this method: each caller once, with every call site in it. */
    incomingCalls(item: CallHierarchyItem): CallHierarchyIncomingCall[] {
        const target = this.memberFromItem(item);
        if (!target) return [];
        return this.resolver.cached(() => {
            const byCaller = new Map<string, CallHierarchyIncomingCall>();
            const add = (f: FileEntry, start: number, length: number) => {
                const at = memberAt(f.decls, start);
                const caller = at ? this.callItem(at.member, this.resolver.entryForDecl(f, at.type))
                    : (() => { const t = typeAt(f.decls, start); return t ? this.typeCallItem(t, f) : undefined; })();
                if (!caller) return;
                const key = `${caller.uri}#${caller.selectionRange.start.line}:${caller.selectionRange.start.character}`;
                const entry = byCaller.get(key) ?? { from: caller, fromRanges: [] };
                entry.fromRanges.push(rangeOf(f, start, start + length));
                byCaller.set(key, entry);
            };
            const { member, owner } = target;
            if (member.kind === 'constructor') {
                // `new Owner(…)` with a matching argument count.
                const name = owner.decl.name;
                for (const f of this.index.allFiles().filter(x => x.origin === 'workspace')) {
                    if (!f.text.includes(name)) continue;
                    const toks = tokenize(f.text);
                    for (let i = 1; i < toks.length - 1; i++) {
                        if (toks[i].text !== name || toks[i - 1].text !== 'new' || toks[i + 1].text !== '(') continue;
                        const r = this.resolver.resolveAt(f, toks[i].start);
                        if (r?.target.kind !== 'type' || r.target.entry.decl.qualifiedName !== owner.decl.qualifiedName) continue;
                        if (this.constructorFor(owner, argCount(toks, i + 1)) !== member) continue;
                        add(f, toks[i].start, name.length);
                    }
                }
            } else {
                for (const loc of this.resolverReferences({ member, owner })) add(loc.file, loc.offset, member.name.length);
            }
            return [...byCaller.values()];
        });
    }

    /** Call sites of a method (its declaration excluded), as file + offset. */
    private resolverReferences(target: { member: MemberDecl; owner: TypeEntry }): { file: FileEntry; offset: number }[] {
        const out: { file: FileEntry; offset: number }[] = [];
        const { member, owner } = target;
        for (const f of this.index.allFiles().filter(x => x.origin === 'workspace')) {
            if (!f.text.includes(member.name)) continue;
            for (const t of tokenize(f.text)) {
                if (t.text !== member.name || t.kind !== 'ident') continue;
                if (f.uri === owner.file.uri && t.start === member.nameStart) continue;
                const r = this.resolver.resolveAt(f, t.start);
                if (r?.target.kind === 'member' && r.target.member === member) out.push({ file: f, offset: t.start });
                else if (r?.target.kind === 'member' && r.target.member.nameStart === member.nameStart && r.target.owner.file.uri === owner.file.uri) {
                    out.push({ file: f, offset: t.start });
                }
            }
        }
        return out;
    }

    /** What this method calls: each callee once, with every call site. */
    outgoingCalls(item: CallHierarchyItem): CallHierarchyOutgoingCall[] {
        const src = this.memberFromItem(item);
        if (!src || src.member.bodyStart === undefined) return [];
        const file = src.owner.file;
        const body = src.member;
        return this.resolver.cached(() => {
            const toks = tokenize(file.text, body.bodyStart!, body.bodyEnd ?? file.text.length);
            const byCallee = new Map<string, CallHierarchyOutgoingCall>();
            for (let i = 0; i < toks.length - 1; i++) {
                const t = toks[i];
                if (t.kind !== 'ident' || toks[i + 1].text !== '(') continue;
                const r = this.resolver.resolveAt(file, t.start);
                let callee: { member: MemberDecl; owner: TypeEntry } | undefined;
                if (r?.target.kind === 'member' && r.target.member.kind === 'method') callee = { member: r.target.member, owner: r.target.owner };
                else if (r?.target.kind === 'type' && toks[i - 1]?.text === 'new') {
                    const ctor = this.constructorFor(r.target.entry, argCount(toks, i + 1));
                    if (ctor) callee = { member: ctor, owner: r.target.entry };
                }
                if (!callee) continue;
                const to = this.callItem(callee.member, callee.owner);
                const key = `${to.uri}#${callee.member.nameStart}`;
                const entry = byCallee.get(key) ?? { to, fromRanges: [] };
                entry.fromRanges.push(rangeOf(file, t.start, t.end));
                byCallee.set(key, entry);
            }
            return [...byCallee.values()];
        });
    }
}
