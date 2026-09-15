import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import fs from 'node:fs/promises';
import { builtinModules, createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { clearImmediate, clearTimeout, setImmediate, setTimeout } from 'node:timers';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { runTests } from '@vscode/test-electron';
import { repositoryRoot, resolveVsixPath, verifyVsix } from './verify-vsix.mjs';

/** Never resolve npm modules: protobufjs may catch its known optional long probe. */
function verifyBundleRequires(bundle, filename) {
  const builtinRequire = createRequire(import.meta.url);
  const builtins = new Set(builtinModules.map(name => name.replace(/^node:/, '')));
  const requested = new Set();
  const unexpected = new Set();
  const vscode = {
    CompletionItem: class {
      constructor(label) {
        this.label = label;
      }
    },
    CompletionItemKind: { Keyword: 14, Value: 11 },
  };
  const module = { exports: {} };
  const sandbox = {
    module,
    exports: module.exports,
    require(name) {
      requested.add(name);
      if (name === 'vscode') return vscode;
      if (builtins.has(name.replace(/^node:/, ''))) return builtinRequire(name);
      // The build verifies long is statically bundled and initializes it after this probe.
      if (name !== 'long') unexpected.add(name);
      throw new Error(`The bundle requires an unpackaged dependency: ${name}`);
    },
    __filename: filename,
    __dirname: path.dirname(filename),
    Buffer,
    process,
    console,
    setTimeout,
    clearTimeout,
    setImmediate,
    clearImmediate,
  };
  sandbox.global = sandbox;
  vm.runInNewContext(bundle.toString('utf8'), sandbox, { filename, timeout: 10000 });
  assert.deepEqual([...unexpected], [], 'The bundle attempted an unknown external npm dependency');
  assert.equal(typeof module.exports.activate, 'function', 'The bundle must export activate');
  assert.equal(typeof module.exports.deactivate, 'function', 'The bundle must export deactivate');
  module.exports.deactivate();
  console.log(
    `Bundle loads without npm resolution; allowed runtime modules: ${[...requested]
      .filter(name => name !== 'long')
      .sort()
      .join(
        ', '
      )}${requested.has('long') ? '; optional long probe rejected before bundled initialization' : ''}`
  );
}

export async function testVsix(vsixPath) {
  const { files } = await verifyVsix(vsixPath);
  // macOS Unix domain socket paths must be shorter than 104 characters.
  const temporaryBase = process.platform === 'darwin' ? '/tmp' : os.tmpdir();
  const temporary = await fs.mkdtemp(path.join(temporaryBase, 'vp-'));
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-proto3-integration-'));
  const extension = path.join(temporary, 'extension');
  const tests = path.join(temporary, 'tests');
  const resultPath = path.join(temporary, 'integration-result.json');
  try {
    for (const [name, contents] of files) {
      if (!name.startsWith('extension/')) continue;
      const destination = path.join(temporary, ...name.split('/'));
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, contents);
    }
    await fs.mkdir(tests);
    await fs.copyFile(
      path.join(repositoryRoot, 'out/test/integration/index.js'),
      path.join(tests, 'index.js')
    );
    verifyBundleRequires(
      files.get('extension/dist/extension.js'),
      path.join(extension, 'dist/extension.js')
    );
    await runTests({
      ...(process.env.VSCODE_EXECUTABLE_PATH
        ? { vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH }
        : { version: process.env.VSCODE_VERSION || 'stable' }),
      extensionDevelopmentPath: extension,
      extensionTestsPath: tests,
      extensionTestsEnv: {
        PROTO3_PACKAGED_TEST: '1',
        PROTO3_PACKAGED_EXTENSION_PATH: extension,
        PROTO3_VSIX_RESULT: resultPath,
        NODE_PATH: '',
      },
      launchArgs: [
        workspace,
        `--user-data-dir=${path.join(temporary, 'data')}`,
        `--extensions-dir=${path.join(temporary, 'extensions')}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-telemetry',
        '--disable-updates',
      ],
    });
    const result = JSON.parse(await fs.readFile(resultPath, 'utf8'));
    assert.equal(
      result.success,
      true,
      'The isolated host must complete all integration assertions'
    );
    assert.equal(await fs.realpath(result.extensionPath), await fs.realpath(extension));
    console.log(`Packaged extension integration passed in VS Code ${result.vscodeVersion}`);
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await testVsix(await resolveVsixPath());
  } catch (error) {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  }
}
