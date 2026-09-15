import * as esbuild from 'esbuild';
import console from 'node:console';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const projectDirectory = path.dirname(fileURLToPath(import.meta.url));
const outputDirectory = path.join(projectDirectory, 'dist');
const args = new Set(process.argv.slice(2));
const production = args.has('--production');
const watch = args.has('--watch');
const supportedArgs = new Set(['--production', '--watch']);
const builtins = new Set(builtinModules.map(name => name.replace(/^node:/, '')));

for (const arg of args) {
  if (!supportedArgs.has(arg)) throw new Error(`Unknown build argument: ${arg}`);
}
if (production && watch) throw new Error('Watch mode is only available for development builds.');

async function packageForInput(input, packages) {
  const absolute = path.resolve(projectDirectory, input);
  if (!absolute.split(path.sep).includes('node_modules')) return;
  let directory = path.dirname(absolute);
  while (directory !== path.dirname(directory)) {
    if (packages.has(directory)) return;
    if (!directory.split(path.sep).includes('node_modules')) break;
    let manifest;
    try {
      manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (manifest?.name && manifest?.version) {
      packages.set(directory, manifest);
      return;
    }
    directory = path.dirname(directory);
  }
  throw new Error(`Cannot identify the package for bundled input: ${input}`);
}

async function thirdPartyNotices(metafile, outputFiles) {
  const packages = new Map();
  for (const input of Object.keys(metafile.inputs)) await packageForInput(input, packages);
  if (![...packages.values()].some(manifest => manifest.name === 'long')) {
    throw new Error('The bundle must include long for protobufjs 64-bit integer support.');
  }

  const sections = new Map();
  for (const [directory, manifest] of packages) {
    const filenames = (await readdir(directory))
      .filter(filename => /^(licen[cs]e|copying|notice)(\.|$)/i.test(filename))
      .sort();
    if (!filenames.some(filename => /^(licen[cs]e|copying)(\.|$)/i.test(filename))) {
      throw new Error(
        `Missing license text for bundled dependency ${manifest.name}@${manifest.version}`
      );
    }
    const documents = [];
    for (const filename of filenames) {
      const text = (await readFile(path.join(directory, filename), 'utf8'))
        .replace(/\r\n/g, '\n')
        .trim();
      if (!text) throw new Error(`Empty license or notice: ${directory}/${filename}`);
      documents.push(`${filename}\n\n${text}`);
    }
    const section = [
      `${manifest.name}@${manifest.version}`,
      `License: ${typeof manifest.license === 'string' ? manifest.license : JSON.stringify(manifest.license ?? 'See license text')}`,
      ...documents,
    ].join('\n\n');
    sections.set(section, `${manifest.name}@${manifest.version}`);
  }

  const legalComments = outputFiles
    .filter(file => file.path.endsWith('.LEGAL.txt'))
    .map(file => file.text.replace(/\r\n/g, '\n').trim())
    .filter(Boolean);
  const notices = [
    'Third-Party Notices',
    'This extension bundles the following third-party packages. Their license and notice texts are reproduced below.',
    ...[...sections]
      .sort((left, right) => (left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0))
      .map(([section]) => section),
    ...(legalComments.length ? ['Additional source notices', ...new Set(legalComments)] : []),
  ];
  return `${notices.join('\n\n----------------------------------------\n\n')}\n`;
}

async function saveBuild(result) {
  for (const output of Object.values(result.metafile.outputs)) {
    for (const imported of output.imports) {
      if (
        imported.external &&
        imported.path !== 'vscode' &&
        !builtins.has(imported.path.replace(/^node:/, ''))
      ) {
        throw new Error(`Unexpected runtime dependency outside the bundle: ${imported.path}`);
      }
    }
  }
  const allowedOutputs = new Set(['extension.js', 'extension.js.map', 'extension.js.LEGAL.txt']);
  for (const output of result.outputFiles) {
    if (
      path.dirname(output.path) !== outputDirectory ||
      !allowedOutputs.has(path.basename(output.path))
    ) {
      throw new Error(`Unexpected build output: ${output.path}`);
    }
  }
  const notices = await thirdPartyNotices(result.metafile, result.outputFiles);
  await mkdir(outputDirectory, { recursive: true });
  for (const output of result.outputFiles) {
    if (!output.path.endsWith('.LEGAL.txt')) await writeFile(output.path, output.contents);
  }
  await writeFile(path.join(outputDirectory, 'THIRD_PARTY_NOTICES.txt'), notices);
  await rm(path.join(outputDirectory, 'extension.js.LEGAL.txt'), { force: true });
  if (production) await rm(path.join(outputDirectory, 'extension.js.map'), { force: true });
}

const buildOptions = {
  absWorkingDir: projectDirectory,
  stdin: {
    // protobufjs probes long dynamically; configure the bundled implementation before loading providers.
    contents: `const protobuf = require('protobufjs');
protobuf.util.Long = require('long');
protobuf.configure();
module.exports = require('./src/proto3Main');`,
    resolveDir: projectDirectory,
    sourcefile: 'extension-entry.cjs',
    loader: 'js',
  },
  outfile: path.join(outputDirectory, 'extension.js'),
  bundle: true,
  platform: 'node',
  target: 'node16',
  format: 'cjs',
  external: ['vscode'],
  minify: production,
  sourcemap: production ? false : 'linked',
  legalComments: 'external',
  banner: { js: '/* Third-party licenses: THIRD_PARTY_NOTICES.txt */' },
  metafile: true,
  write: false,
  logLevel: 'silent',
  plugins: [
    {
      name: 'extension-artifacts',
      setup(build) {
        build.onStart(() => {
          if (watch) console.log('[watch] build started');
        });
        build.onEnd(async result => {
          const artifactErrors = [];
          try {
            if (result.errors.length === 0) await saveBuild(result);
          } catch (error) {
            artifactErrors.push({ text: error instanceof Error ? error.message : String(error) });
          }
          for (const kind of ['warnings', 'errors']) {
            const diagnostics =
              kind === 'errors' ? [...result.errors, ...artifactErrors] : result.warnings;
            for (const diagnostic of diagnostics) {
              const location = diagnostic.location;
              const file = location?.file || 'esbuild.mjs';
              const line = location?.line || 1;
              const column = (location?.column ?? 0) + 1;
              const level = kind === 'errors' ? 'error' : 'warning';
              console.error(`${file}:${line}:${column}: ${level}: ${diagnostic.text}`);
            }
          }
          if (watch) console.log('[watch] build finished');
          return { errors: artifactErrors };
        });
      },
    },
  ],
};

if (watch) {
  const context = await esbuild.context(buildOptions);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      await context.dispose();
      process.exit(0);
    });
  }
  await context.watch();
} else {
  try {
    await esbuild.build(buildOptions);
  } catch {
    process.exitCode = 1;
  }
}
