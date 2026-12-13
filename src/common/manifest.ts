// Build.sj manifest knowledge shared by the language server and the extension: the manifest
// keys, capability names, array-field parsing and validation (SuperJManifestValidator).

import * as fs from 'fs';
import * as path from 'path';
import { BUILD_FILE } from './toolchain';

export const CAPABILITY_NAMES = ['console', 'env', 'exec', 'ffi', 'fs.read', 'fs.write', 'memory.direct', 'net'];

export const MANIFEST_KEYS: [string, string, string][] = [
    ['name', 'String', 'package name; the binary is target/<profile>/<name>'],
    ['version', 'String', 'package version'],
    ['spec', 'String', 'language spec version targeted'],
    ['entry', 'String', 'fully-qualified main class'],
    ['dependencies', 'String[]', 'path dependencies: { name, path, … }'],
    ['gitDependencies', 'String[]', 'git dependencies: { name, url, rev, … }'],
    ['workspaceMembers', 'String[]', 'workspace member directories'],
    ['capabilities', 'String[]', 'claim layer: { package, "grants", … } — grants from ' + CAPABILITY_NAMES.join(', ')],
    ['architecture', 'String[]', 'claim layer: { package, "allowed imports", … } — complete or absent'],
    ['features', 'String[]', 'optional features'],
    ['defaultFeatures', 'String[]', 'features enabled by default'],
    ['releaseSimd', 'String', 'release SIMD level: sse2 | avx2 | none'],
    ['releaseOpt', 'int', 'release optimization level'],
    ['releaseTargetCpu', 'String', 'release target CPU'],
    ['releaseBoundsCheck', 'boolean', 'keep bounds checks in release builds'],
    ['nativeSources', 'String[]', 'C sources compiled and linked alongside'],
    ['linkLibs', 'String[]', 'extra libraries to link'],
    ['linkerFlags', 'String[]', 'extra linker flags'],
    ['warnings', 'String[]', 'warnings to enable'],
    ['warningsAsErrors', 'String[]', 'warnings promoted to errors'],
    ['buildScript', 'String', 'build script'],
];

export interface StrLit { value: string; start: number; end: number }

/** The string literals of `static final String[] <key> = { … };`, or undefined when absent. */
export function arrayField(text: string, key: string): { items: StrLit[]; keyStart: number; open: number; close: number } | undefined {
    const re = new RegExp(`\\b${key}\\s*=\\s*\\{`, 'g');
    const m = re.exec(stripComments(text));
    if (!m) return undefined;
    const open = m.index + m[0].length - 1;
    let i = open + 1;
    const items: StrLit[] = [];
    while (i < text.length && text[i] !== '}') {
        if (text[i] === '"') {
            let j = i + 1;
            while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
            items.push({ value: text.slice(i + 1, j), start: i, end: j + 1 });
            i = j + 1;
            continue;
        }
        if (text.startsWith('//', i)) { i = text.indexOf('\n', i); if (i < 0) break; continue; }
        if (text.startsWith('/*', i)) { i = text.indexOf('*/', i) + 2; if (i < 2) break; continue; }
        i++;
    }
    return { items, keyStart: m.index, open, close: i };
}

/** Blank out comments (keeping offsets) so commented-out keys are ignored. */
export function stripComments(text: string): string {
    return text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, s => s.replace(/[^\n]/g, ' '));
}


export interface ManifestProblem {
    start: number;
    end: number;
    message: string;
    severity: 'error' | 'warning';
}

/**
 * Problems in a Build.sj's text. `buildFile` is its path (dependency paths resolve against its
 * directory); `projectPackages` are the packages declared under the project's src/.
 */
export function validateManifest(text: string, buildFile: string, projectPackages: Set<string>): ManifestProblem[] {
    const out: ManifestProblem[] = [];
    const add = (start: number, end: number, message: string, severity: 'error' | 'warning' = 'error') => {
        out.push({ start, end, message, severity });
    };
    const root = path.dirname(buildFile);

    // capabilities: (package, grants) pairs
    const caps = arrayField(text, 'capabilities');
    if (caps) {
        if (caps.items.length % 2 === 1) {
            const last = caps.items[caps.items.length - 1];
            add(last.start, last.end, 'capabilities: odd-length array — last key has no grants value (expected key/value pairs)');
        }
        for (let i = 1; i < caps.items.length; i += 2) {
            const g = caps.items[i];
            let off = g.start + 1;
            for (const part of g.value.split(',')) {
                const name = part.trim();
                const at = off + part.indexOf(name);
                if (name && !CAPABILITY_NAMES.includes(name)) {
                    add(at, at + name.length, `Unknown capability '${name}'. Known: ${CAPABILITY_NAMES.join(', ')}.`);
                }
                off += part.length + 1;
            }
        }
        for (let i = 0; i < caps.items.length; i += 2) {
            const k = caps.items[i];
            if (k.value.startsWith('sj.')) add(k.start, k.end, `'${k.value}': the SDK (sj.*) is not granted capabilities; name a project package or dependency.`, 'warning');
        }
    }

    // architecture: (package, allowed-imports) pairs; complete or absent
    const arch = arrayField(text, 'architecture');
    if (arch) {
        if (arch.items.length % 2 === 1) {
            const last = arch.items[arch.items.length - 1];
            add(last.start, last.end, 'architecture: odd-length array — last key has no allowed-imports value (expected key/value pairs)');
        }
        const pkgs = projectPackages;
        const deps = dependencyNames(text);
        const keys = new Set<string>();
        for (let i = 0; i < arch.items.length; i += 2) {
            const k = arch.items[i];
            keys.add(k.value);
            if (pkgs.size && !pkgs.has(k.value)) add(k.start, k.end, `'${k.value}' is not a package of this project.`, 'warning');
            const v = arch.items[i + 1];
            if (!v) continue;
            let off = v.start + 1;
            for (const part of v.value.split(',')) {
                const name = part.trim();
                const at = off + part.indexOf(name);
                if (name.startsWith('sj.') || name === 'sj') {
                    add(at, at + name.length, `'${name}': sj.* imports are always permitted and are never listed.`, 'warning');
                } else if (name && pkgs.size && !pkgs.has(name) && !deps.has(name)) {
                    add(at, at + name.length, `'${name}' is neither a package of this project nor a dependency.`, 'warning');
                }
                off += part.length + 1;
            }
        }
        const missing = [...pkgs].filter(p => !keys.has(p));
        if (missing.length) {
            add(arch.keyStart, arch.keyStart + 'architecture'.length,
                `architecture is complete or absent: no entry for ${missing.map(m => `'${m}'`).join(', ')}.`);
        }
    }

    // dependencies: (name, path) pairs — the path must hold a Build.sj
    const deps = arrayField(text, 'dependencies');
    if (deps && deps.items.length >= 2) {
        for (let i = 1; i < deps.items.length; i += 2) {
            const p = deps.items[i];
            const dir = path.resolve(root, p.value);
            if (!fs.existsSync(path.join(dir, BUILD_FILE))) {
                add(p.start, p.end, `No ${BUILD_FILE} at '${p.value}' (resolved to ${dir}).`, 'warning');
            }
        }
    }
    const git = arrayField(text, 'gitDependencies');
    if (git && git.items.length % 3 !== 0) {
        const last = git.items[git.items.length - 1];
        add(last.start, last.end, 'gitDependencies: expected { name, url, rev } triples.');
    }
    return out;
}

export function dependencyNames(text: string): Set<string> {
    const s = new Set<string>();
    const d = arrayField(text, 'dependencies');
    if (d) for (let i = 0; i < d.items.length; i += 2) s.add(d.items[i].value);
    const g = arrayField(text, 'gitDependencies');
    if (g) for (let i = 0; i < g.items.length; i += 3) s.add(g.items[i].value);
    return s;
}
