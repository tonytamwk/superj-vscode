// What the SuperJ manual says about a diagnostic code: `$SJ_HOME/manual/diagnostics.md` has a
// section (`### W_X — title`) or a one-line entry (`- **`E_X`**: …`) for most codes. Diagnostics
// whose code is documented link to it, and the client shows the entry.

import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';

const CODE = /^[EW]_[A-Z0-9_]+$/;

/** Every documented code and its entry, as markdown. */
export function parseManual(md: string): Map<string, string> {
    const out = new Map<string, string>();
    const lines = md.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const head = /^###\s+(.*?)\s+—\s+(.*)$/.exec(line);
        if (head && head[1].split(/\s*\/\s*/).every(c => CODE.test(c))) {
            let j = i + 1;
            while (j < lines.length && !/^(#{1,3}\s|---\s*$)/.test(lines[j])) j++;
            const body = `## ${head[1]} — ${head[2]}\n\n${lines.slice(i + 1, j).join('\n').trim()}`;
            for (const c of head[1].split(/\s*\/\s*/)) if (!out.has(c)) out.set(c, body);
            i = j - 1;
            continue;
        }
        if (/^- \*\*`[EW]_/.test(line)) {
            // The entry runs on over indented lines.
            let j = i + 1;
            while (j < lines.length && /^\s{2,}\S/.test(lines[j])) j++;
            const text = lines.slice(i, j).map(l => l.trim()).join(' ').replace(/^- /, '');
            // Its codes lead it: **`A`** / **`B`** …
            const lead = /^((?:\*\*`[EW]_[A-Z0-9_]+`\*\*\s*\/?\s*)+)/.exec(text);
            const codes = lead ? [...lead[1].matchAll(/`([EW]_[A-Z0-9_]+)`/g)].map(m => m[1]) : [];
            for (const c of codes) if (!out.has(c)) out.set(c, text);
            i = j - 1;
        }
    }
    return out;
}

export class Manual {
    private cache?: { file: string; mtime: number; entries: Map<string, string> };

    constructor(private sjHome: () => string | undefined) { }

    private file(): string | undefined {
        const home = this.sjHome();
        return home ? path.join(home, 'manual', 'diagnostics.md') : undefined;
    }

    private entries(): Map<string, string> {
        const file = this.file();
        if (!file) return new Map();
        let mtime: number;
        try { mtime = fs.statSync(file).mtimeMs; } catch { return new Map(); }
        if (this.cache?.file !== file || this.cache.mtime !== mtime) {
            this.cache = { file, mtime, entries: parseManual(fs.readFileSync(file, 'utf8')) };
        }
        return this.cache.entries;
    }

    has(code: string): boolean { return this.entries().has(code); }

    /** The entry for `code` as a markdown page, or undefined when the manual does not document it. */
    explain(code: string): string | undefined {
        const e = this.entries().get(code);
        if (!e) return undefined;
        const page = e.startsWith('## ') ? e : `## ${code}\n\n${e}`;
        // In-page links point into the full manual, which this page is cut from.
        const manual = this.file()!;
        const html = manual.replace(/\.md$/, '.html');
        const base = fs.existsSync(html) ? html : manual;
        const fixed = page.replace(/\]\(#([\w-]+)\)/g, (_, a) => `](${pathUrl(base)}#${a})`);
        return `${fixed}\n\n---\n\nFrom the SuperJ manual: [diagnostics](${pathUrl(base)})\n`;
    }
}

function pathUrl(p: string): string { return pathToFileURL(p).href; }
