// Client-side toolchain helpers: the shared lookup in common/toolchain.ts, fed from VS Code
// settings, plus what only the extension needs (the output channel, lldb-dap).

import * as fs from 'fs';
import * as vscode from 'vscode';
import * as core from './common/toolchain';

export {
    BUILD_FILE, findBuildRoot, findProject, readManifestString, setWorkspaceFolders, shellQuote, sjHomeFailureMessage, toolchainMissing,
} from './common/toolchain';
export type { Toolchain } from './common/toolchain';

export const output = vscode.window.createOutputChannel('SuperJ');

function cfg() {
    return vscode.workspace.getConfiguration('superj');
}

export function resolveToolchain(): core.Toolchain {
    return core.resolveToolchain({ sjHome: cfg().get<string>('sjHome'), superjPath: cfg().get<string>('superjPath') });
}

export function toolEnv(tc = resolveToolchain()): NodeJS.ProcessEnv {
    return core.toolEnv(tc);
}

export function sdkPath(tc = resolveToolchain()): string | undefined {
    return core.sdkPath(tc);
}

export function lldbDap(): string | undefined {
    const s = cfg().get<string>('lldbDapPath')?.trim();
    if (s) return core.expandHome(s);
    for (const n of ['lldb-dap', 'lldb-vscode']) {
        const p = core.which(n);
        if (p) return p;
    }
    // Common LLVM install locations.
    const candidates = [
        '/opt/homebrew/opt/llvm/bin/lldb-dap', '/usr/local/opt/llvm/bin/lldb-dap',
        ...['22', '21', '20', '19', '18'].map(v => `/usr/lib/llvm-${v}/bin/lldb-dap`),
        ...['22', '21', '20', '19', '18'].map(v => `/usr/lib/llvm${v}/bin/lldb-dap`),
        ...['22', '21', '20', '19', '18'].map(v => `/opt/homebrew/opt/llvm@${v}/bin/lldb-dap`),
    ];
    return candidates.find(p => fs.existsSync(p));
}

export function run(cmd: string, args: string[], cwd: string, opts: { timeoutMs?: number; token?: vscode.CancellationToken } = {}) {
    const ac = new AbortController();
    opts.token?.onCancellationRequested(() => ac.abort());
    return core.run(resolveToolchain(), cmd, args, cwd, { timeoutMs: opts.timeoutMs, signal: ac.signal });
}
