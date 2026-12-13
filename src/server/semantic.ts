// Semantic highlighting: what each identifier is (type, field, local, parameter, method, …),
// which a TextMate grammar cannot tell. Resolution reuses the resolver; one pass caches each
// method's local scopes so a large file stays fast.

import { Range, SemanticTokens, SemanticTokensBuilder, SemanticTokensLegend } from 'vscode-languageserver';
import { allTypes, LocalVar, MemberDecl, memberAt, Token, tokenize, TypeDecl, typeAt, visibleLocals } from '../common/scanner';
import { danglingDot, matchesKind, Resolver } from './resolver';
import { FileEntry, SymbolIndex, TypeEntry } from './workspace';

const TYPES = ['namespace', 'class', 'interface', 'enum', 'struct', 'typeParameter', 'parameter', 'variable', 'property', 'enumMember', 'method'] as const;
const MODIFIERS = ['declaration', 'static', 'readonly', 'defaultLibrary'] as const;

type TokType = typeof TYPES[number];
type TokMod = typeof MODIFIERS[number];

export const LEGEND: SemanticTokensLegend = { tokenTypes: [...TYPES], tokenModifiers: [...MODIFIERS] };

interface Classified { type: TokType; mods: TokMod[] }

function typeKind(t: TypeDecl): TokType {
    return t.kind === 'interface' ? 'interface' : t.kind === 'enum' ? 'enum' : t.kind === 'struct' ? 'struct' : 'class';
}

function typeToken(e: TypeEntry, decl = false): Classified {
    const mods: TokMod[] = [];
    if (decl) mods.push('declaration');
    if (e.file.origin === 'sdk') mods.push('defaultLibrary');
    return { type: typeKind(e.decl), mods };
}

function memberToken(m: MemberDecl, owner: TypeEntry, decl = false): Classified {
    const mods: TokMod[] = [];
    if (decl) mods.push('declaration');
    if (m.isStatic) mods.push('static');
    if (m.kind === 'enumConstant' || (m.kind === 'field' && m.modifiers.includes('final'))) mods.push('readonly');
    if (owner.file.origin === 'sdk') mods.push('defaultLibrary');
    const type: TokType = m.kind === 'method' ? 'method' : m.kind === 'constructor' ? 'class' : m.kind === 'enumConstant' ? 'enumMember' : 'property';
    return { type, mods };
}

function localToken(l: LocalVar, decl: boolean): Classified {
    return { type: l.isParam ? 'parameter' : 'variable', mods: decl ? ['declaration'] : [] };
}

/** `<T, U extends X>` → `T`, `U`. */
function typeParamNames(tp: string): string[] {
    const inner = tp.replace(/^<|>$/g, '');
    const out: string[] = [];
    let depth = 0, cur = '';
    for (const ch of inner + ',') {
        if (ch === '<') depth++;
        if (ch === '>') depth--;
        if (ch === ',' && depth === 0) {
            const n = /^\s*([\w$]+)/.exec(cur)?.[1];
            if (n) out.push(n);
            cur = '';
            continue;
        }
        cur += ch;
    }
    return out;
}

export class SemanticTokensProvider {
    constructor(private index: SymbolIndex, private resolver: Resolver) { }

    tokens(file: FileEntry, range?: Range): SemanticTokens {
        return this.resolver.cached(() => this.build(file, range));
    }

    private build(file: FileEntry, range?: Range): SemanticTokens {
        const builder = new SemanticTokensBuilder();
        const text = file.text;
        const toks = tokenize(text);
        const from = range ? file.doc.offsetAt(range.start) : 0;
        const to = range ? file.doc.offsetAt(range.end) : text.length;

        // Declarations by name offset.
        const decls = new Map<number, Classified>();
        for (const t of allTypes(file.decls)) {
            const e = this.resolver.entryForDecl(file, t);
            decls.set(t.nameStart, typeToken(e, true));
            for (const m of t.members) decls.set(m.nameStart, memberToken(m, e, true));
        }
        const packages = new Set(this.index.packages());
        const isPackagePrefix = (q: string) => packages.has(q) || [...packages].some(p => p.startsWith(q + '.'));
        const importRanges = file.decls.imports.map(i => [i.start, i.end] as const);
        const pkgDecl = /^\s*package\s+([\w.]+)/m.exec(text);
        const pkgRange = pkgDecl ? [pkgDecl.index, pkgDecl.index + pkgDecl[0].length] as const : undefined;

        const push = (t: Token, c: Classified | undefined) => {
            if (!c) return;
            const p = file.doc.positionAt(t.start);
            let bits = 0;
            for (const m of c.mods) bits |= 1 << MODIFIERS.indexOf(m);
            builder.push(p.line, p.character, t.end - t.start, TYPES.indexOf(c.type), bits);
        };

        for (let i = 0; i < toks.length; i++) {
            const t = toks[i];
            if (t.kind !== 'ident' || t.end < from || t.start > to) continue;
            if (pkgRange && t.start >= pkgRange[0] && t.end <= pkgRange[1]) { push(t, { type: 'namespace', mods: [] }); continue; }
            const imp = importRanges.findIndex(([a, b]) => t.start >= a && t.end <= b);
            if (imp >= 0) { push(t, this.importToken(file, imp, t)); continue; }
            const d = decls.get(t.start);
            if (d) { push(t, d); continue; }
            push(t, this.classify(file, toks, i, isPackagePrefix));
        }
        return builder.build();
    }

    /** A segment of `import [static] a.b.C[.m];`: packages, then the type, then a static member. */
    private importToken(file: FileEntry, n: number, t: Token): Classified | undefined {
        const imp = file.decls.imports[n];
        const upto = file.text.slice(imp.start, t.end).replace(/\s+/g, '');
        const e = this.index.byQualifiedName(upto);
        if (e) return typeToken(e);
        if (imp.isStatic) {
            const owner = this.index.byQualifiedName(upto.slice(0, upto.lastIndexOf('.')));
            const m = owner?.decl.members.find(x => x.name === t.text);
            if (owner && m) return memberToken(m, owner);
        }
        return { type: 'namespace', mods: [] };
    }

    private classify(file: FileEntry, toks: Token[], i: number, isPackagePrefix: (q: string) => boolean): Classified | undefined {
        const t = toks[i], prev = toks[i - 1], next = toks[i + 1];
        const name = t.text;
        const offset = t.start;
        const isCall = next?.text === '(';
        const from = typeAt(file.decls, offset);

        // After a `.`: a member of the receiver, an inner type, or part of a qualified name.
        if (prev?.text === '.' && !danglingDot(file.text, toks, i - 1)) {
            const recv = this.resolver.resolveChain(file, toks, i - 1, offset);
            if (recv?.entry) {
                const hit = this.index.membersOf(recv.entry).find(x => x.member.name === name && matchesKind(x.member, isCall));
                if (hit) return memberToken(hit.member, hit.owner);
                const inner = recv.entry.decl.types.find(x => x.name === name);
                if (inner) return typeToken(this.resolver.entryForDecl(recv.entry.file, inner));
            }
            if (recv && name === 'length') return { type: 'property', mods: ['readonly'] };
            if (isCall) return { type: 'method', mods: [] };
            const q = this.qualified(toks, i);
            if (q) {
                const e = this.index.byQualifiedName(q);
                if (e) return typeToken(e);
                if (isPackagePrefix(q)) return { type: 'namespace', mods: [] };
            }
            return recv ? { type: 'property', mods: [] } : undefined;
        }

        if (prev?.text === 'new') {
            const e = this.index.resolveType(name, file.decls, from);
            return e ? typeToken(e) : undefined;
        }

        // Parameters and locals (declarations included).
        const m = memberAt(file.decls, offset);
        if (m && (m.member.kind === 'method' || m.member.kind === 'constructor')) {
            const scopes = this.resolver.scopes(file, m.member);
            const declared = scopes.find(l => !l.isParam && l.offset === offset);
            if (declared) return localToken(declared, true);
            const inHeader = offset > m.member.nameStart && (m.member.bodyStart === undefined || offset < m.member.bodyStart);
            if (inHeader) {
                const p = scopes.find(l => l.isParam && l.name === name);
                if (p && (next?.text === ',' || next?.text === ')' || next?.text === '[')) return localToken(p, true);
            } else if (!isCall) {
                const l = visibleLocals(scopes, offset + name.length).filter(x => x.name === name && (x.isParam || x.offset <= offset)).pop();
                if (l) return localToken(l, false);
            }
        }

        if (isCall) {
            const hit = this.resolver.findUnqualifiedMember(file, offset, name, true);
            return hit ? memberToken(hit.member, hit.owner) : { type: 'method', mods: [] };
        }
        const field = this.resolver.findUnqualifiedMember(file, offset, name, false);
        if (field) return memberToken(field.member, field.owner);
        for (let ty = from; ty; ty = ty.outer) {
            if (typeParamNames(ty.typeParams).includes(name)) return { type: 'typeParameter', mods: [] };
        }
        const e = this.index.resolveType(name, file.decls, from);
        if (e) return typeToken(e);
        if (next?.text === '.' && isPackagePrefix(name)) return { type: 'namespace', mods: [] };
        return undefined;
    }

    /** `a.b.c` ending at token `i`, when it is a plain dotted name. */
    private qualified(toks: Token[], i: number): string | undefined {
        const parts = [toks[i].text];
        let k = i - 1;
        while (toks[k]?.text === '.' && toks[k - 1]?.kind === 'ident') { parts.unshift(toks[k - 1].text); k -= 2; }
        return parts.length > 1 ? parts.join('.') : undefined;
    }
}
