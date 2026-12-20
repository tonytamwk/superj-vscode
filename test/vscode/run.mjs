// Runs test/vscode/suite.js inside a real VS Code window, with this extension loaded from the
// working tree, against a fresh copy of test/fixtures. Uses the installed `code` (or
// $VSCODE_BIN) with a throwaway profile, so nothing is downloaded and your own settings and
// extensions are not involved. Needs a display.
//
//   npm run test:vscode            (builds first)
//   VSCODE_BIN=/path/to/code node test/vscode/run.mjs

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const code = process.env.VSCODE_BIN || 'code';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'superj-vscode-test-'));
const workspace = path.join(tmp, 'workspace');
const results = path.join(tmp, 'results.json');
fs.cpSync(path.join(repo, 'test/fixtures'), workspace, { recursive: true });
// A project above the opened folder, which nothing in the workspace may be taken to belong to.
fs.writeFileSync(path.join(tmp, 'Build.sj'), 'public class Build {\n    static final String name = "outer";\n}\n');

const r = spawnSync(code, [
    '--user-data-dir', path.join(tmp, 'user'),
    '--extensions-dir', path.join(tmp, 'extensions'),
    '--disable-extensions',
    '--disable-workspace-trust',
    '--skip-welcome', '--skip-release-notes',
    '--new-window', '--wait',
    `--extensionDevelopmentPath=${repo}`,
    `--extensionTestsPath=${path.join(here, 'suite.js')}`,
    workspace,
], { env: { ...process.env, SJ_VSCODE_RESULTS: results }, stdio: ['ignore', 'ignore', 'inherit'], timeout: 10 * 60_000 });

if (r.error) {
    console.error(`could not start VS Code (${code}): ${r.error.message}`);
    process.exit(2);
}
if (!fs.existsSync(results)) {
    console.error(`VS Code exited (status ${r.status}) without writing results`);
    process.exit(2);
}
const { tests } = JSON.parse(fs.readFileSync(results, 'utf8'));
let failed = 0;
for (const t of tests) {
    if (t.skipped) console.log(`- ${t.name} # SKIP ${t.skipped}`);
    else if (t.error) { failed++; console.log(`✖ ${t.name} (${t.ms} ms)\n${t.error.replace(/^/gm, '    ')}`); }
    else console.log(`✔ ${t.name} (${t.ms} ms)`);
}
console.log(`\n${tests.length - failed} passed, ${failed} failed`);
// On failure keep the workspace and VS Code's logs (the SuperJ output channel included).
if (failed) console.log(`kept for inspection: ${tmp}`);
else fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
