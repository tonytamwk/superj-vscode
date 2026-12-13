// Checking unsaved edits. `superj check` reads only files on disk, so the server keeps a mirror
// of each project in a temp directory: unchanged files are symlinks to the real ones, open
// buffers are written as real files, and Build.sj's path dependencies are rewritten so they
// still resolve from the mirror. The check runs in the mirror; its paths map back to the
// real files.

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { arrayField } from '../common/manifest';
import { BUILD_FILE } from '../common/toolchain';

const SKIP = new Set(['target', '.git', 'node_modules']);

/** Per-process scratch area; removed by dispose(). */
const BASE = path.join(os.tmpdir(), `superj-ls-${process.pid}`);

function key(p: string) {
    return crypto.createHash('sha1').update(p).digest('hex').slice(0, 12);
}

export interface Shadow {
    /** The mirror's root: run the check here. */
    dir: string;
    /** A path the check reported, mapped back to the real file. */
    toReal(p: string): string;
}

/**
 * Mirror a Build.sj project root, with `overlays` (real path → text) replacing files on disk.
 * The mirror is reused between calls, so only what changed is touched.
 */
export function shadowProject(root: string, overlays: Map<string, string>): Shadow {
    const dir = path.join(BASE, key(root), path.basename(root));
    fs.mkdirSync(dir, { recursive: true });
    sync(root, dir, overlays, 0);
    // Build.sj: always a real file, with path dependencies relative to the mirror.
    const bf = path.join(root, BUILD_FILE);
    const manifest = overlays.get(bf) ?? fs.readFileSync(bf, 'utf8');
    writeIfChanged(path.join(dir, BUILD_FILE), rewriteDependencies(manifest, root, dir));
    return { dir, toReal: p => mapPrefix(p, dir, root) };
}

/** A loose file (no Build.sj): checked as a copy with the same name. */
export function shadowFile(file: string, text: string): Shadow {
    const dir = path.join(BASE, key(file));
    fs.mkdirSync(dir, { recursive: true });
    const copy = path.join(dir, path.basename(file));
    writeIfChanged(copy, text);
    return { dir, toReal: p => (path.resolve(dir, p) === copy ? file : p) };
}

export function disposeShadows() {
    try { fs.rmSync(BASE, { recursive: true, force: true }); } catch { /* ignore */ }
}

function mapPrefix(p: string, from: string, to: string): string {
    if (p === from) return to;
    return p.startsWith(from + path.sep) ? to + p.slice(from.length) : p;
}

/** Make `dst` mirror `src`: directories recreated, files symlinked unless overlaid. */
function sync(src: string, dst: string, overlays: Map<string, string>, depth: number) {
    if (depth > 16) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(src, { withFileTypes: true }); } catch { return; }
    const wanted = new Set<string>();
    for (const e of entries) {
        if (SKIP.has(e.name) || (depth === 0 && e.name === BUILD_FILE)) continue;
        const s = path.join(src, e.name), d = path.join(dst, e.name);
        wanted.add(e.name);
        if (e.isDirectory()) {
            const cur = lstat(d);
            if (cur && !cur.isDirectory()) fs.rmSync(d, { force: true });
            if (!cur || !cur.isDirectory()) fs.mkdirSync(d);
            sync(s, d, overlays, depth + 1);
        } else {
            const text = overlays.get(s);
            if (text !== undefined) {
                writeIfChanged(d, text);
            } else {
                ensureLink(s, d);
            }
        }
    }
    // Overlaid files that exist only in the editor (new, unsaved to disk).
    for (const [p, text] of overlays) {
        if (path.dirname(p) !== src || wanted.has(path.basename(p))) continue;
        wanted.add(path.basename(p));
        writeIfChanged(path.join(dst, path.basename(p)), text);
    }
    // Drop what no longer exists (keep the mirror's own build output).
    let have: string[] = [];
    try { have = fs.readdirSync(dst); } catch { /* ignore */ }
    for (const n of have) {
        if (wanted.has(n) || SKIP.has(n) || (depth === 0 && n === BUILD_FILE)) continue;
        fs.rmSync(path.join(dst, n), { recursive: true, force: true });
    }
}

function lstat(p: string): fs.Stats | undefined {
    try { return fs.lstatSync(p); } catch { return undefined; }
}

function ensureLink(target: string, link: string) {
    const cur = lstat(link);
    if (cur?.isSymbolicLink()) {
        try { if (fs.readlinkSync(link) === target) return; } catch { /* replace */ }
    }
    if (cur) fs.rmSync(link, { recursive: true, force: true });
    fs.symlinkSync(target, link);
}

/**
 * Write an editor buffer into the mirror. Never through a symlink: mirror links point at the
 * user's real files, and writing through one (even a dangling one, left by a file renamed
 * since) would save the buffer to disk, or recreate a file the user just moved.
 */
function writeIfChanged(p: string, text: string) {
    const cur = lstat(p);
    if (cur?.isSymbolicLink()) fs.rmSync(p, { force: true });
    else {
        try { if (fs.readFileSync(p, 'utf8') === text) return; } catch { /* write */ }
    }
    fs.writeFileSync(p, text);
}

/** `dependencies = { name, path, … }`: relative paths re-expressed from the mirror. */
export function rewriteDependencies(text: string, root: string, mirror: string): string {
    const deps = arrayField(text, 'dependencies');
    if (!deps) return text;
    let out = text;
    // Back to front so earlier offsets stay valid.
    const lastPath = deps.items.length - 1 - ((deps.items.length - 1) % 2 === 0 ? 1 : 0);
    for (let i = lastPath; i >= 1; i -= 2) {
        const it = deps.items[i];
        if (path.isAbsolute(it.value)) continue;
        const rel = path.relative(mirror, path.resolve(root, it.value)).split(path.sep).join('/');
        out = out.slice(0, it.start) + JSON.stringify(rel) + out.slice(it.end);
    }
    return out;
}
