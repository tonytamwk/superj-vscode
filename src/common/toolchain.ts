// Locating the SuperJ toolchain (SJ_HOME, superj) and Build.sj projects, with no dependency on
// the VS Code API so the language server and the extension can both use it.
//
// Mirrors the IntelliJ plugin's SuperJBuildPlan.resolveSjHome order: an explicit setting, the
// process environment, the login shell (a GUI-launched editor does not read shell profiles),
// then the directory holding `superj` on PATH.

import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/** The `superj.*` settings the toolchain lookup reads. */
export interface ToolchainSettings {
    sjHome?: string;
    superjPath?: string;
}

let loginShellSjHome: string | null | undefined;

export function looksLikeSjHome(dir: string): boolean {
    try {
        return fs.existsSync(path.join(dir, 'bin', 'superj')) || fs.existsSync(path.join(dir, 'sdk'));
    } catch {
        return false;
    }
}

function sjHomeFromLoginShell(): string | undefined {
    if (loginShellSjHome !== undefined) return loginShellSjHome ?? undefined;
    loginShellSjHome = null;
    const shell = process.env.SHELL;
    if (!shell || process.platform === 'win32') return undefined;
    try {
        const r = cp.spawnSync(shell, ['-lc', 'printf %s "$SJ_HOME"'], { timeout: 5000, encoding: 'utf8' });
        const v = (r.stdout ?? '').trim();
        if (v) loginShellSjHome = v;
    } catch { /* ignore */ }
    return loginShellSjHome ?? undefined;
}

export function which(exe: string): string | undefined {
    const dirs = (process.env.PATH ?? '').split(path.delimiter);
    for (const d of dirs) {
        if (!d) continue;
        const p = path.join(d, exe);
        try {
            if (fs.statSync(p).isFile()) return p;
        } catch { /* next */ }
    }
    return undefined;
}

export interface Toolchain {
    sjHome?: string;
    superj: string;
    tried: string[];
}

export function resolveToolchain(settings: ToolchainSettings): Toolchain {
    const tried: string[] = [];
    let sjHome: string | undefined;
    const fromSetting = settings.sjHome?.trim();
    tried.push(`superj.sjHome setting: ${fromSetting || 'empty'}`);
    if (fromSetting) sjHome = expandHome(fromSetting);
    if (!sjHome) {
        const env = process.env.SJ_HOME;
        tried.push(`SJ_HOME in the editor's environment: ${env || 'not set'}`);
        if (env) sjHome = env;
    }
    if (!sjHome) {
        const ls = sjHomeFromLoginShell();
        tried.push(`SJ_HOME from the login shell ($SHELL -lc): ${ls || 'not set'}`);
        if (ls) sjHome = ls;
    }
    const onPath = which('superj');
    if (!sjHome && onPath) {
        const real = safeRealpath(onPath);
        const home = path.dirname(path.dirname(real));
        tried.push(`parent of superj on PATH: ${home}`);
        if (looksLikeSjHome(home)) sjHome = home;
    }
    let superj = settings.superjPath?.trim() ?? '';
    if (superj) superj = expandHome(superj);
    if (!superj && sjHome && fs.existsSync(path.join(sjHome, 'bin', 'superj'))) superj = path.join(sjHome, 'bin', 'superj');
    if (!superj) superj = onPath ?? 'superj';
    return { sjHome, superj, tried };
}

/** No SJ_HOME and no `superj` anywhere: nothing can be run. */
export function toolchainMissing(tc: Toolchain): boolean {
    return !tc.sjHome && tc.superj === 'superj';
}

function safeRealpath(p: string): string {
    try { return fs.realpathSync(p); } catch { return p; }
}

export function expandHome(p: string): string {
    if (p.startsWith('~/') || p === '~') return path.join(process.env.HOME ?? '', p.slice(1));
    return p;
}

/** Environment for child processes: SJ_HOME set when we know it. */
export function toolEnv(tc: Toolchain): NodeJS.ProcessEnv {
    const env = { ...process.env };
    if (tc.sjHome) {
        env.SJ_HOME = tc.sjHome;
        const bin = path.join(tc.sjHome, 'bin');
        if (!(env.PATH ?? '').split(path.delimiter).includes(bin)) env.PATH = bin + path.delimiter + (env.PATH ?? '');
    }
    return env;
}

export function sjHomeFailureMessage(tc: Toolchain): string {
    return 'Cannot find SJ_HOME. Tried, in order:\n  ' + tc.tried.join('\n  ') +
        '\n\nFix: set "superj.sjHome" in settings, or export SJ_HOME in your shell profile.';
}

export function sdkPath(tc: Toolchain): string | undefined {
    if (!tc.sjHome) return undefined;
    const p = path.join(tc.sjHome, 'sdk');
    return fs.existsSync(p) ? p : undefined;
}

export function sdkStubsDir(tc: Toolchain): string | undefined {
    const sdk = sdkPath(tc);
    if (!sdk) return undefined;
    const stubs = path.join(sdk, 'stubs');
    return fs.existsSync(stubs) ? stubs : undefined;
}

// ---------------------------------------------------------------------------------------------
// Build.sj projects

export const BUILD_FILE = 'Build.sj';

let workspaceFolders: string[] = [];

/** The folders open in the editor: the search for a Build.sj does not go above them. */
export function setWorkspaceFolders(folders: string[]) {
    workspaceFolders = folders.map(f => path.resolve(f));
}

/** The outermost open folder holding `dir`, or undefined when it is outside all of them. */
function workspaceFolderOf(dir: string): string | undefined {
    return workspaceFolders
        .filter(f => {
            const rel = path.relative(f, dir);
            return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
        })
        .sort((a, b) => a.length - b.length)[0];
}

/**
 * The nearest directory at or above `start` holding a Build.sj. The search ends at the open
 * workspace folder; for a file outside every open folder, at the filesystem root.
 */
export function findBuildRoot(start: string): string | undefined {
    let dir = start;
    try {
        if (fs.statSync(dir).isFile()) dir = path.dirname(dir);
    } catch {
        dir = path.dirname(dir);
    }
    const top = workspaceFolderOf(dir);
    for (; ;) {
        if (fs.existsSync(path.join(dir, BUILD_FILE))) return dir;
        if (dir === top) return undefined;
        const up = path.dirname(dir);
        if (up === dir) return undefined;
        dir = up;
    }
}

/** A Build.sj's static final String fields, read by pattern (the manifest is parsed, never run). */
export function readManifestString(buildFile: string, field: string): string | undefined {
    try {
        const text = fs.readFileSync(buildFile, 'utf8');
        const re = new RegExp(`\\b${field}\\s*=\\s*"([^"]*)"`);
        return re.exec(text)?.[1];
    } catch {
        return undefined;
    }
}

/** The Build.sj project member owning `file`: the nearest Build.sj that declares a `name`. */
export function findProject(file: string): { root: string; name?: string; entry?: string } | undefined {
    const root = findBuildRoot(path.dirname(file));
    if (!root) return undefined;
    const bf = path.join(root, BUILD_FILE);
    const name = readManifestString(bf, 'name');
    // A workspace root (only workspaceMembers) has no name of its own.
    return name ? { root, name, entry: readManifestString(bf, 'entry') } : { root };
}

export interface RunResult { code: number | null; stdout: string; stderr: string }

/** Run a command to completion. `signal` aborting kills it. */
export function run(tc: Toolchain, cmd: string, args: string[], cwd: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
    return new Promise(resolve => {
        const child = cp.spawn(cmd, args, { cwd, env: toolEnv(tc) });
        let stdout = '', stderr = '';
        child.stdout.on('data', d => { stdout += d; });
        child.stderr.on('data', d => { stderr += d; });
        const timer = opts.timeoutMs ? setTimeout(() => child.kill(), opts.timeoutMs) : undefined;
        const onAbort = () => child.kill();
        opts.signal?.addEventListener('abort', onAbort, { once: true });
        const done = (r: RunResult) => {
            if (timer) clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            resolve(r);
        };
        child.on('error', e => done({ code: -1, stdout, stderr: stderr + String(e) }));
        child.on('close', code => done({ code, stdout, stderr }));
    });
}

export function shellQuote(s: string): string {
    if (/^[\w@%+=:,./-]+$/.test(s)) return s;
    return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Every .sj file under `dir` except Build.sj, skipping build output and VCS folders. */
export function* walkSources(dir: string, depth = 0): Generator<string> {
    if (depth > 12) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
        if (e.name === 'target' || e.name === '.git' || e.name === 'node_modules') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) yield* walkSources(p, depth + 1);
        else if (e.isFile() && e.name.endsWith('.sj') && e.name !== BUILD_FILE) yield p;
    }
}
