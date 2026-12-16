import * as path from 'path';

export function splitOptions(args: readonly string[], cwd: string) {
  const includes: string[] = [];
  const options: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    let raw: string | undefined;
    if (arg === '-I' || arg === '--proto_path') {
      if (args[i + 1] && !args[i + 1].startsWith('-')) raw = args[++i];
    } else if (arg.startsWith('--proto_path=')) {
      raw = arg.slice('--proto_path='.length);
    } else if (arg.startsWith('-I')) {
      raw = arg.slice(2);
    } else {
      options.push(arg);
    }
    const directory = raw?.replace(/^(['"])(.*)\1$/, '$2');
    if (directory) includes.push(path.resolve(cwd, directory));
  }
  return { includes: [...new Set(includes)], options };
}

export function protoIncludePaths(args: readonly string[], cwd: string): string[] {
  return splitOptions(args, cwd).includes;
}

export function expandVariables(
  value: string,
  cwd: string,
  folder: (name: string) => string | undefined,
  setting: (key: string) => unknown,
  resolving = new Set<string>()
): string {
  return value.replace(/\$\{([^}]+)\}/g, (match, name: string) => {
    if (name === 'workspaceRoot' || name === 'workspaceFolder') return cwd;
    if (name.startsWith('workspaceFolder:')) return folder(name.slice(16)) ?? match;
    if (/^env[.:]/.test(name)) return process.env[name.slice(4)] ?? '';
    if (!/^config[.:]/.test(name)) return match;
    const key = name.slice(7);
    if (resolving.has(key)) return match;
    const nested = setting(key);
    if (nested === undefined || nested === null) return match;
    return expandVariables(String(nested), cwd, folder, setting, new Set(resolving).add(key));
  });
}
