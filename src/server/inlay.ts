// Inlay hints: parameter names at call sites (`dist2(o: q)`). Overloads are matched by argument
// count; where overloads of that arity disagree on a parameter's name, no hint is shown for it.

import { InlayHint, InlayHintKind, Range } from 'vscode-languageserver';
import { allTypes, MemberDecl, Token, tokenize, typeAt } from '../common/scanner';
import { Resolver } from './resolver';
import { FileEntry, SymbolIndex } from './workspace';

export type ParameterNameHints = 'none' | 'literals' | 'all';

/** Parameter names and whether the last one is varargs. */
export function paramNames(params: string): { names: string[]; varargs: boolean } {
    const names: string[] = [];
    let varargs = false, depth = 0, cur = '';
    for (const ch of params + ',') {
        if (ch === '<') depth++;
        if (ch === '>') depth--;
        if (ch === ',' && depth === 0) {
            const p = cur.trim();
            const m = /([A-Za-z_$][\w$]*)\s*(?:\[\s*\])*$/.exec(p);
            if (m) { names.push(m[1]); varargs = p.includes('...'); }
            cur = '';
            continue;
        }
        cur += ch;
    }
    return { names, varargs };
}

const LITERAL_KEYWORDS = new Set(['true', 'false', 'null']);

export class InlayHints {
    constructor(private index: SymbolIndex, private resolver: Resolver) { }

    hints(file: FileEntry, range: Range, mode: ParameterNameHints): InlayHint[] {
        if (mode === 'none') return [];
        return this.resolver.cached(() => this.build(file, range, mode));
    }

    private build(file: FileEntry, range: Range, mode: ParameterNameHints): InlayHint[] {
        const out: InlayHint[] = [];
        const from = file.doc.offsetAt(range.start), to = file.doc.offsetAt(range.end);
        const toks = tokenize(file.text);
        const declNames = new Set<number>();
        for (const t of allTypes(file.decls)) for (const m of t.members) declNames.add(m.nameStart);

        for (let j = 1; j < toks.length; j++) {
            if (toks[j].text !== '(' || toks[j].start < from || toks[j].start > to) continue;
            const nameTok = toks[j - 1];
            if (nameTok.kind !== 'ident' || declNames.has(nameTok.start)) continue;
            const args = splitArgs(toks, j);
            if (!args?.length) continue;
            const candidates = this.callees(file, toks, j).filter(m => {
                const { names, varargs } = paramNames(m.params);
                return varargs ? args.length >= names.length - 1 : names.length === args.length;
            });
            if (!candidates.length) continue;
            const lists = candidates.map(m => paramNames(m.params));
            for (let k = 0; k < args.length; k++) {
                const names = new Set(lists.map(l => l.names[Math.min(k, l.names.length - 1)]));
                if (names.size !== 1) continue;
                const pname = [...names][0];
                if (!pname || this.redundant(nameTok.text, pname, lists[0].names.length, args[k], toks, mode)) continue;
                // Varargs: only the first of the trailing arguments gets the name.
                if (lists.every(l => l.varargs) && k > lists[0].names.length - 1) continue;
                out.push({
                    position: file.doc.positionAt(toks[args[k][0]].start),
                    label: `${pname}:`,
                    kind: InlayHintKind.Parameter,
                    paddingRight: true,
                });
            }
        }
        return out;
    }

    /** The methods or constructors a call at `(` index `j` may bind to. */
    private callees(file: FileEntry, toks: Token[], j: number): MemberDecl[] {
        const name = toks[j - 1].text, offset = toks[j - 1].start;
        const from = typeAt(file.decls, offset);
        if (toks[j - 2]?.text === 'new') {
            const e = this.index.resolveType(name, file.decls, from);
            return e ? e.decl.members.filter(m => m.kind === 'constructor') : [];
        }
        if (toks[j - 2]?.text === '.') {
            const recv = this.resolver.resolveChain(file, toks, j - 2, offset);
            return recv?.entry ? this.index.membersOf(recv.entry).filter(x => x.member.kind === 'method' && x.member.name === name).map(x => x.member) : [];
        }
        for (let t = from; t; t = t.outer) {
            const ms = this.index.membersOf(this.resolver.entryForDecl(file, t)).filter(x => x.member.kind === 'method' && x.member.name === name);
            if (ms.length) return ms.map(x => x.member);
        }
        return [];
    }

    /** Whether a hint would only repeat what the code already says. */
    private redundant(method: string, pname: string, arity: number, arg: [number, number], toks: Token[], mode: ParameterNameHints): boolean {
        const first = toks[arg[0]], last = toks[arg[1]];
        const single = arg[0] === arg[1];
        const literal = single && (first.kind === 'number' || first.kind === 'string' || first.kind === 'char' || LITERAL_KEYWORDS.has(first.text))
            || (arg[1] === arg[0] + 1 && first.text === '-' && last.kind === 'number');
        if (mode === 'literals' && !literal) return true;
        // `setName(name)`, `width(w)`: the method's name already says it.
        if (arity === 1 && method.toLowerCase().endsWith(pname.toLowerCase())) return true;
        // `f(x)` for parameter `x`, `f(p.x)` for `x`.
        return last.kind === 'ident' && last.text.toLowerCase() === pname.toLowerCase();
    }
}

/** The arguments of the call whose `(` is at index `open`, as [first, last] token indexes. */
export function splitArgs(toks: Token[], open: number): [number, number][] | undefined {
    const out: [number, number][] = [];
    let depth = 0, start = open + 1;
    for (let k = open + 1; k < toks.length; k++) {
        const x = toks[k].text;
        if (x === '(' || x === '[' || x === '{') depth++;
        else if (x === ')' || x === ']' || x === '}') {
            if (depth === 0) {
                if (x !== ')') return undefined;
                if (k > start) out.push([start, k - 1]);
                return out;
            }
            depth--;
        } else if (x === ';' && depth === 0) return undefined;
        else if (x === ',' && depth === 0) {
            if (k === start) return undefined;
            out.push([start, k - 1]);
            start = k + 1;
        }
    }
    return undefined;
}
