// Links in Build.sj: path dependencies and workspace members open their Build.sj, git
// dependencies their repository page, `entry` the main class, and file fields (nativeSources,
// buildScript) the file.

import * as fs from 'fs';
import * as path from 'path';
import { DocumentLink, Range } from 'vscode-languageserver';
import { arrayField, StrLit, stripComments } from '../common/manifest';
import { BUILD_FILE } from '../common/toolchain';
import { FileEntry, pathToUri, SymbolIndex } from './workspace';

/** A string field's literal: `key = "value"`. */
function stringField(text: string, key: string): StrLit | undefined {
    const m = new RegExp(`\\b${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(stripComments(text));
    if (!m) return undefined;
    const start = m.index + m[0].length - m[1].length - 2;
    return { value: m[1], start, end: start + m[1].length + 2 };
}

/** A web page for a git URL: https as is, `git@host:owner/repo(.git)` rewritten. */
export function repoPage(url: string): string | undefined {
    if (/^https?:\/\//.test(url)) return url.replace(/\.git$/, '');
    const ssh = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+?)(?:\.git)?$/.exec(url);
    return ssh ? `https://${ssh[1]}/${ssh[2]}` : undefined;
}

export function manifestLinks(file: FileEntry, index: SymbolIndex): DocumentLink[] {
    const text = file.text;
    const dir = path.dirname(file.fsPath);
    const out: DocumentLink[] = [];
    // The link covers the string's contents, not its quotes.
    const link = (lit: StrLit, target: string, tooltip: string) =>
        out.push({ range: Range.create(file.doc.positionAt(lit.start + 1), file.doc.positionAt(lit.end - 1)), target, tooltip });
    const project = (lit: StrLit, what: string) => {
        const build = path.join(path.resolve(dir, lit.value), BUILD_FILE);
        if (fs.existsSync(build)) link(lit, pathToUri(build), `Open ${what} ${path.relative(dir, build) || BUILD_FILE}`);
    };

    // dependencies = { name, path, … }: the path; the name links there too.
    const deps = arrayField(text, 'dependencies');
    if (deps) for (let i = 0; i + 1 < deps.items.length; i += 2) {
        project(deps.items[i + 1], 'dependency');
        project({ ...deps.items[i], value: deps.items[i + 1].value }, 'dependency');
    }
    // gitDependencies = { name, url, rev, … }
    const git = arrayField(text, 'gitDependencies');
    if (git) for (let i = 0; i + 1 < git.items.length; i += 3) {
        const page = repoPage(git.items[i + 1].value);
        if (page) link(git.items[i + 1], page, `Open ${page}`);
    }
    const members = arrayField(text, 'workspaceMembers');
    if (members) for (const m of members.items) project(m, 'member');
    for (const key of ['nativeSources']) {
        const f = arrayField(text, key);
        if (f) for (const s of f.items) {
            const p = path.resolve(dir, s.value);
            if (fs.existsSync(p) && fs.statSync(p).isFile()) link(s, pathToUri(p), `Open ${s.value}`);
        }
    }
    const script = stringField(text, 'buildScript');
    if (script) {
        const p = path.resolve(dir, script.value);
        if (fs.existsSync(p)) link(script, pathToUri(p), `Open ${script.value}`);
    }
    // entry = "app.Main": the main class's declaration.
    const entry = stringField(text, 'entry');
    if (entry) {
        const t = index.byQualifiedName(entry.value);
        if (t) {
            const p = t.file.doc.positionAt(t.decl.nameStart);
            link(entry, `${t.file.uri}#L${p.line + 1},${p.character + 1}`, `Open ${entry.value}`);
        }
    }
    return out;
}
