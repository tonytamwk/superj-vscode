// A small LSP client for the tests: starts out/server.js over stdio on a temporary copy of the
// fixture projects and exposes requests, notifications and the latest published diagnostics.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SERVER = path.join(here, '..', 'out', 'server.js');
export const FIXTURES = path.join(here, 'fixtures');

/** Whether a SuperJ toolchain is available (tests that run `superj check` need one). */
export const HAS_SUPERJ = (() => {
    try { return spawnSync('superj', ['--help'], { stdio: 'ignore' }).status !== null; } catch { return false; }
})();

/** Copy the fixtures to a fresh temp directory; returns its path. */
export function copyFixtures() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superj-ls-test-'));
    fs.cpSync(FIXTURES, dir, { recursive: true });
    return dir;
}

export class Client {
    constructor(root, settings = {}) {
        this.root = root;
        this.settings = settings;
        this.id = 0;
        this.pending = new Map();
        this.diagnostics = new Map();
        this.notifications = [];
        this.buf = Buffer.alloc(0);
        this.versions = new Map();
        this.proc = spawn(process.execPath, [SERVER, '--stdio'], { stdio: ['pipe', 'pipe', 'inherit'] });
        this.proc.stdout.on('data', d => this.onData(d));
    }

    onData(d) {
        this.buf = Buffer.concat([this.buf, d]);
        for (; ;) {
            const h = this.buf.indexOf('\r\n\r\n');
            if (h < 0) return;
            const len = +/Content-Length: (\d+)/.exec(this.buf.subarray(0, h).toString())[1];
            if (this.buf.length < h + 4 + len) return;
            const msg = JSON.parse(this.buf.subarray(h + 4, h + 4 + len).toString());
            this.buf = this.buf.subarray(h + 4 + len);
            if (msg.id !== undefined && msg.method) {
                const result = msg.method === 'workspace/configuration' ? msg.params.items.map(() => this.settings) : null;
                this.send({ jsonrpc: '2.0', id: msg.id, result });
            } else if (msg.id !== undefined) {
                this.pending.get(msg.id)?.(msg);
                this.pending.delete(msg.id);
            } else {
                this.notifications.push(msg);
                if (msg.method === 'textDocument/publishDiagnostics') this.diagnostics.set(msg.params.uri, msg.params.diagnostics);
            }
        }
    }

    send(m) {
        const s = JSON.stringify(m);
        this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`);
    }

    /** A request; resolves to its result, or rejects with the error message. */
    request(method, params) {
        return new Promise((resolve, reject) => {
            const i = ++this.id;
            this.pending.set(i, m => (m.error ? reject(new Error(m.error.message)) : resolve(m.result)));
            this.send({ jsonrpc: '2.0', id: i, method, params });
        });
    }

    notify(method, params) { this.send({ jsonrpc: '2.0', method, params }); }

    uri(rel) { return pathToFileURL(path.join(this.root, rel)).href; }

    read(rel) { return fs.readFileSync(path.join(this.root, rel), 'utf8'); }

    async start() {
        await this.request('initialize', {
            processId: process.pid,
            workspaceFolders: [{ uri: pathToFileURL(this.root).href, name: 'fixtures' }],
            initializationOptions: { uriScheme: 'vscode', ...this.settings },
            capabilities: {
                workspace: { configuration: true, workspaceFolders: true, didChangeWatchedFiles: { dynamicRegistration: true } },
                textDocument: { rename: { prepareSupport: true } },
            },
        });
        this.notify('initialized', {});
        // Wait for the first index.
        await this.waitFor(() => this.notifications.some(n => n.method === 'superj/indexChanged'), 10000);
    }

    open(rel, text = this.read(rel)) {
        this.versions.set(rel, 1);
        this.notify('textDocument/didOpen', { textDocument: { uri: this.uri(rel), languageId: 'superj', version: 1, text } });
        return text;
    }

    change(rel, text) {
        const v = (this.versions.get(rel) ?? 1) + 1;
        this.versions.set(rel, v);
        this.notify('textDocument/didChange', { textDocument: { uri: this.uri(rel), version: v }, contentChanges: [{ text }] });
    }

    diags(rel) { return this.diagnostics.get(this.uri(rel)) ?? []; }

    async waitFor(pred, timeoutMs = 8000) {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end) {
            const v = pred();
            if (v) return v;
            await new Promise(r => setTimeout(r, 25));
        }
        throw new Error('timed out waiting');
    }

    async stop() {
        try { await this.request('shutdown'); } catch { /* gone */ }
        this.notify('exit');
        await new Promise(r => { this.proc.on('exit', r); setTimeout(r, 1000); });
    }
}

/** The position of `needle` in `text` (plus `delta` characters). */
export function pos(text, needle, delta = 0, nth = 0) {
    let i = -1;
    for (let k = 0; k <= nth; k++) {
        i = text.indexOf(needle, i + 1);
        if (i < 0) throw new Error(`not found: ${needle}`);
    }
    i += delta;
    const before = text.slice(0, i).split('\n');
    return { line: before.length - 1, character: before[before.length - 1].length };
}

/** Apply LSP TextEdits to a text. */
export function applyEdits(text, edits) {
    const offset = p => {
        const lines = text.split('\n');
        let o = 0;
        for (let i = 0; i < p.line; i++) o += lines[i].length + 1;
        return o + p.character;
    };
    const sorted = edits.map(e => ({ s: offset(e.range.start), e: offset(e.range.end), t: e.newText })).sort((a, b) => b.s - a.s);
    for (const e of sorted) text = text.slice(0, e.s) + e.t + text.slice(e.e);
    return text;
}
