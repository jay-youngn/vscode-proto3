import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getProject, ProtoProject } from './proto3Configuration';
import { includeArguments, protocFailure, ProtocResult, runProtoc } from './proto3Compiler';

function validationOptions(options: string[]): string[] {
  const allowed = new Set([
    '--experimental_allow_proto3_optional',
    '--experimental_editions',
    '--fatal_warnings',
    '--disallow_services',
    '--descriptor_set_in',
    '--direct_dependencies',
    '--direct_dependencies_violation_msg',
  ]);
  const values = new Set([
    '--descriptor_set_in',
    '--direct_dependencies',
    '--direct_dependencies_violation_msg',
  ]);
  const result: string[] = [];
  for (let index = 0; index < options.length; index++) {
    const option = options[index];
    const flag = option.split('=')[0];
    if (!allowed.has(flag)) continue;
    result.push(option);
    if (values.has(flag) && !option.includes('=') && index + 1 < options.length) {
      result.push(options[++index]);
    }
  }
  return result;
}

function diagnosticRange(
  document: vscode.TextDocument,
  line: number,
  column?: number
): vscode.Range {
  const row = Math.max(0, Math.min(document.lineCount - 1, line - 1));
  const text = document.lineAt(row).text;
  let character = 0;
  let visual = 0;
  const target = Math.max(0, (column ?? 1) - 1);
  for (const codepoint of text) {
    if (visual >= target) break;
    const width = codepoint === '\t' ? 8 - (visual % 8) : Buffer.byteLength(codepoint, 'utf8');
    if (visual + width > target) break;
    visual += width;
    character += codepoint.length;
  }
  const token = text.slice(character).match(/^[^\s;{}\[\],<>()=]+/);
  const end = Math.min(text.length, character + (token?.[0].length || 1));
  return new vscode.Range(row, character, row, end);
}

async function sourcePath(file: string, project: ProtoProject): Promise<string> {
  if (path.isAbsolute(file)) return path.normalize(file);
  for (const include of project.includes) {
    const candidate = path.resolve(include, file);
    try {
      if ((await fs.promises.stat(candidate)).isFile()) return candidate;
    } catch {
      // protoc also searches the next include directory when a file is absent.
    }
  }
  return path.resolve(project.cwd, file);
}

export class Proto3LanguageDiagnosticProvider implements vscode.Disposable {
  private readonly errors = vscode.languages.createDiagnosticCollection('proto3');
  private readonly pending = new Map<string, symbol>();
  private readonly closeListener = vscode.workspace.onDidCloseTextDocument(document => {
    this.pending.delete(document.uri.toString());
    this.errors.delete(document.uri);
  });
  private disposed = false;

  public clear(): void {
    this.pending.clear();
    this.errors.clear();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pending.clear();
    this.closeListener.dispose();
    this.errors.dispose();
  }

  public async validate(document: vscode.TextDocument): Promise<void> {
    if (this.disposed) return;
    const key = document.uri.toString();
    const request = Symbol(key);
    this.pending.set(key, request);
    const version = document.version;
    const current = () =>
      !this.disposed &&
      !document.isClosed &&
      !document.isDirty &&
      document.version === version &&
      this.pending.get(key) === request;
    if (
      document.isUntitled ||
      document.isClosed ||
      document.isDirty ||
      document.languageId !== 'proto3' ||
      vscode.workspace.isTrusted === false
    ) {
      this.pending.delete(key);
      this.errors.delete(document.uri);
      return;
    }
    let temporary: string | undefined;
    try {
      const project = getProject(document.uri);
      temporary = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vscode-proto3-'));
      const result = await runProtoc(project, [
        ...includeArguments(project),
        ...validationOptions(project.options),
        `--descriptor_set_out=${path.join(temporary, 'validation.pb')}`,
        path.resolve(document.fileName),
      ]);
      const diagnostics = await this.parseDiagnostics(result, document, project);
      if (current()) this.errors.set(document.uri, diagnostics);
    } catch (error) {
      if (current()) {
        const diagnostic = new vscode.Diagnostic(
          new vscode.Range(0, 0, 0, 0),
          `Unable to validate proto. ${String(error)}`,
          vscode.DiagnosticSeverity.Error
        );
        diagnostic.source = 'protoc';
        this.errors.set(document.uri, [diagnostic]);
      }
    } finally {
      if (temporary) {
        try {
          await fs.promises.rm(temporary, { recursive: true, force: true });
        } catch (error) {
          console.error('Unable to remove protoc temporary directory.', error);
        }
      }
      if (this.pending.get(key) === request) this.pending.delete(key);
    }
  }

  private async parseDiagnostics(
    result: ProtocResult,
    document: vscode.TextDocument,
    project: ProtoProject
  ): Promise<vscode.Diagnostic[]> {
    const diagnostics: vscode.Diagnostic[] = [];
    const unlocated: string[] = [];
    const target = path.resolve(document.fileName);
    for (const line of result.stderr.split(/\r?\n/).filter(line => line.trim())) {
      const match = line.match(/^(.+?):(\d+)(?::(\d+))?:\s*(.*)$/);
      let range = new vscode.Range(0, 0, 0, 0);
      let message = line.trim();
      if (match) {
        if ((await sourcePath(match[1], project)) !== target) {
          unlocated.push(line);
          continue;
        }
        range = diagnosticRange(
          document,
          Number(match[2]),
          match[3] ? Number(match[3]) : undefined
        );
        message = match[4];
      }
      const warning = /^(?:\[.*?\]\s*)?warning\s*:/i.test(message);
      const diagnostic = new vscode.Diagnostic(
        range,
        message.replace(/^(?:warning|error)\s*:\s*/i, ''),
        warning ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error
      );
      diagnostic.source = 'protoc';
      diagnostics.push(diagnostic);
    }
    if (
      result.error &&
      !diagnostics.some(item => item.severity === vscode.DiagnosticSeverity.Error)
    ) {
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 0),
        unlocated.join('\n') || protocFailure(result),
        vscode.DiagnosticSeverity.Error
      );
      diagnostic.source = 'protoc';
      diagnostics.push(diagnostic);
    }
    return diagnostics;
  }
}
