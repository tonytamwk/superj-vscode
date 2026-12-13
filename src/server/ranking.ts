// Expected-type ranking for completion: where the code expects a type (`int n = |`, an
// argument, a `return`, a condition), items of that type move to the top. Exact matches and
// subtypes come first, then numeric widenings (an `int` where a `long` is wanted) and `null`
// for a reference type. Nothing is removed, and the order is unchanged when no type is known.

import { CompletionItem, CompletionItemKind } from 'vscode-languageserver';
import { stripGenerics, typeAt } from '../common/scanner';
import { FileEntry, SymbolIndex, TypeEntry } from './workspace';

const NUMERIC = ['byte', 'short', 'char', 'int', 'long', 'float', 'double'];
const PRIMITIVE = new Set([...NUMERIC, 'boolean', 'void']);

/** Kinds whose `labelDetails.description` is the item's type. */
const TYPED_KINDS = new Set<CompletionItemKind>([
    CompletionItemKind.Variable, CompletionItemKind.Field, CompletionItemKind.Property, CompletionItemKind.Method,
    CompletionItemKind.Function, CompletionItemKind.EnumMember, CompletionItemKind.Constant,
]);
/** Kinds whose label is the type itself (constructor items after `new`). */
const CONSTRUCTOR_KINDS = new Set<CompletionItemKind>([CompletionItemKind.Constructor]);

function normalize(t: string): string {
    return stripGenerics(t.replace(/\b(final|local)\b/g, '').trim()).replace(/\.\.\.$/, '[]').replace(/\s+/g, '');
}

function simple(t: string): string {
    const arr = /(\[\])*$/.exec(t)![0];
    const base = t.slice(0, t.length - arr.length);
    return base.slice(base.lastIndexOf('.') + 1) + arr;
}

/** A parameter's type from its text in a signature: `final int... xs` → `int...`. */
export function paramTypeText(param: string): string | undefined {
    const m = /^(.*?)\s*[A-Za-z_$][\w$]*\s*(?:\[\s*\])*$/.exec(param.replace(/@\w+\s*/g, '').trim());
    return m?.[1] || undefined;
}

export class ExpectedTypeRanking {
    private resolved = new Map<string, TypeEntry | undefined>();

    constructor(private index: SymbolIndex) { }

    /**
     * Re-rank `items` for an `expected` type at `offset`. Matching items get a sort prefix that
     * puts them first; the best one is preselected.
     */
    rank(items: CompletionItem[], expected: string | undefined, file: FileEntry, offset: number): CompletionItem[] {
        if (!expected) return items;
        const want = normalize(expected);
        if (!want || want === 'void' || want === 'Object' || want === 'var') return items;
        this.resolved.clear();
        const from = typeAt(file.decls, offset);
        let best: CompletionItem | undefined;
        for (const item of items) {
            const r = this.match(item, want, file, from);
            if (r === undefined) continue;
            item.sortText = `!${r}${item.sortText ?? item.label}`;
            if (r === 0 && (!best || item.sortText < best.sortText!)) best = item;
        }
        if (best) best.preselect = true;
        return items;
    }

    /** 0: the expected type or a subtype; 1: assignable by widening, or `null`. */
    private match(item: CompletionItem, want: string, file: FileEntry, from: ReturnType<typeof typeAt>): 0 | 1 | undefined {
        if (item.kind === CompletionItemKind.Keyword) {
            if ((item.label === 'true' || item.label === 'false') && want === 'boolean') return 0;
            if (item.label === 'null' && !PRIMITIVE.has(want)) return 1;
            return undefined;
        }
        let type: string | undefined;
        if (item.kind !== undefined && TYPED_KINDS.has(item.kind)) type = item.labelDetails?.description;
        else if (item.kind !== undefined && CONSTRUCTOR_KINDS.has(item.kind)) type = item.label;
        if (!type) return undefined;
        const have = normalize(type);
        if (have === 'void') return undefined;
        if (have === want || simple(have) === simple(want)) return 0;
        const hi = NUMERIC.indexOf(have), wi = NUMERIC.indexOf(want);
        if (hi >= 0 && wi >= 0) return (hi < wi && !(have === 'char' && wi < NUMERIC.indexOf('int'))) ? 1 : undefined;
        if (PRIMITIVE.has(have) || PRIMITIVE.has(want) || have.endsWith(']') || want.endsWith(']')) return undefined;
        // A subtype of the expected type.
        const sub = this.entry(have, file, from), sup = this.entry(want, file, from);
        if (!sub || !sup) return undefined;
        return this.index.supertypes(sub).some(s => s.decl.qualifiedName === sup.decl.qualifiedName) ? 0 : undefined;
    }

    private entry(name: string, file: FileEntry, from: ReturnType<typeof typeAt>): TypeEntry | undefined {
        if (!this.resolved.has(name)) this.resolved.set(name, this.index.resolveType(name, file.decls, from));
        return this.resolved.get(name);
    }
}
