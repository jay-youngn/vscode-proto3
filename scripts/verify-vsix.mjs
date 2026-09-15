import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yauzl from 'yauzl';

export const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function resolveVsixPath(args = process.argv.slice(2)) {
  if (args.length === 2 && args[0] === '--vsix') return path.resolve(args[1]);
  assert.equal(args.length, 0, 'Usage: node scripts/verify-vsix.mjs [--vsix PATH]');
  const manifest = JSON.parse(await fs.readFile(path.join(repositoryRoot, 'package.json'), 'utf8'));
  return path.join(repositoryRoot, `vscode-proto3-${manifest.version}.vsix`);
}

function checkArchivePath(name) {
  assert.ok(name && !name.includes('\\') && !name.includes('\0'), `Invalid ZIP path: ${name}`);
  assert.ok(!path.posix.isAbsolute(name) && !/^[A-Za-z]:/.test(name), `Absolute ZIP path: ${name}`);
  const parts = name.replace(/\/$/, '').split('/');
  assert.ok(
    parts.every(part => part && part !== '.' && part !== '..'),
    `Unsafe ZIP path: ${name}`
  );
}

/** Read the real ZIP contents; callers share this validation before extraction. */
export async function readVsixArchive(vsixPath) {
  const archive = await new Promise((resolve, reject) => {
    yauzl.open(vsixPath, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error) reject(error);
      else resolve(zip);
    });
  });
  return new Promise((resolve, reject) => {
    const files = new Map();
    const names = new Set();
    let totalSize = 0;
    let failed = false;
    const fail = error => {
      if (failed) return;
      failed = true;
      archive.close();
      reject(error);
    };
    archive.on('error', fail);
    archive.on('end', () => resolve(files));
    archive.on('entry', entry => {
      try {
        checkArchivePath(entry.fileName);
        assert.ok(!names.has(entry.fileName), `Duplicate ZIP entry: ${entry.fileName}`);
        names.add(entry.fileName);
        const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
        assert.ok(mode !== 0o120000, `ZIP symlinks are not allowed: ${entry.fileName}`);
        totalSize += entry.uncompressedSize;
        assert.ok(
          totalSize <= 64 * 1024 * 1024,
          'VSIX exceeds the 64 MiB unpacked validation limit'
        );
        if (entry.fileName.endsWith('/')) {
          archive.readEntry();
          return;
        }
        archive.openReadStream(entry, (error, stream) => {
          if (error) return fail(error);
          const chunks = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('error', fail);
          stream.on('end', () => {
            if (failed) return;
            files.set(entry.fileName, Buffer.concat(chunks));
            archive.readEntry();
          });
        });
      } catch (error) {
        fail(error);
      }
    });
    archive.readEntry();
  });
}

function manifestAsset(asset) {
  assert.equal(typeof asset, 'string', 'Manifest asset paths must be strings');
  const normalized = asset.replace(/^\.\//, '');
  checkArchivePath(normalized);
  return `extension/${normalized}`;
}

export function verifyArchive(files) {
  assert.ok(files.size <= 20, `VSIX contains ${files.size} files; expected at most 20`);
  assert.ok(files.has('extension/package.json'), 'The VSIX is missing package.json');
  const manifest = JSON.parse(files.get('extension/package.json').toString('utf8'));
  assert.ok(manifest.contributes?.grammars?.length, 'The manifest must contribute its grammars');
  assert.ok(manifest.contributes?.snippets?.length, 'The manifest must contribute its snippets');
  assert.equal(manifestAsset(manifest.main), 'extension/dist/extension.js');
  assert.deepEqual(
    [...files.keys()].filter(name => /\.[cm]?js$/i.test(name)),
    ['extension/dist/extension.js'],
    'The packaged extension must have exactly one JavaScript bundle'
  );
  const required = new Set([
    '[Content_Types].xml',
    'extension.vsixmanifest',
    'extension/package.json',
    'extension/dist/extension.js',
    'extension/dist/THIRD_PARTY_NOTICES.txt',
    'extension/LICENSE.txt',
    'extension/README.md',
    'extension/CHANGELOG.md',
    'extension/CONTRIBUTORS',
    manifestAsset(manifest.icon),
    ...(manifest.contributes?.grammars ?? []).map(grammar => manifestAsset(grammar.path)),
    ...(manifest.contributes?.snippets ?? []).map(snippet => manifestAsset(snippet.path)),
  ]);
  for (const name of required) {
    assert.ok(files.has(name), `Missing packaged runtime asset or document: ${name}`);
    assert.ok(files.get(name).length > 0, `Empty packaged asset: ${name}`);
  }
  // An allowlist rejects source, tests, maps, dependencies, and configuration files together.
  for (const name of files.keys()) {
    assert.ok(
      !/(^|\/)(?:src|tests?|out|node_modules|scripts|\.[^/]+)(?:\/|$)|\.(?:ts|map)$/i.test(name),
      `Development content is not allowed in the VSIX: ${name}`
    );
    assert.ok(required.has(name), `Unexpected packaged file: ${name}`);
  }
  return manifest;
}

export async function verifyVsix(vsixPath) {
  const files = await readVsixArchive(vsixPath);
  const manifest = verifyArchive(files);
  console.log(
    `VSIX verified: ${path.basename(vsixPath)}, ${files.size} files, one JavaScript bundle`
  );
  return { files, manifest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    await verifyVsix(await resolveVsixPath());
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
