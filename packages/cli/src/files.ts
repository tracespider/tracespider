import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

/** A generated JavaScript file and its external source map. */
export interface SourceFile {
  /** Absolute path of the JavaScript file. */
  file: string;
  /** Absolute path of its source map. */
  map: string;
  /** The JavaScript file's path relative to the directory it was found in, with `/` separators. */
  name: string;
}

const SCRIPT = /\.[cm]?js$/;

/**
 * Finds JavaScript files with an external source map in the given files and directories. The map is the file named
 * by a trailing `sourceMappingURL` comment, or `<file>.map` next to the script when there is no comment (hidden maps).
 */
export async function findSourceFiles(paths: string[], warn: (message: string) => void = () => {}): Promise<SourceFile[]> {
  const found = new Map<string, SourceFile>();
  for (const path of paths) {
    const root = resolve(path);
    const info = await stat(root).catch(() => undefined);
    if (!info) throw new Error(`Path not found: ${path}`);
    const files = info.isDirectory() ? await walk(root) : [root];
    const base = info.isDirectory() ? root : dirname(root);
    for (const file of files) {
      if (!SCRIPT.test(file) || found.has(file)) continue;
      const map = await mapFor(file, await readFile(file, 'utf8'), warn);
      if (map) found.set(file, { file, map, name: relative(base, file).split(sep).join('/') });
    }
  }
  return [...found.values()];
}

/** The external map of a script, or `undefined` when it has none. */
export async function mapFor(file: string, code: string, warn: (message: string) => void = () => {}): Promise<string | undefined> {
  const url = sourceMappingUrl(code);
  let candidate = `${file}.map`;
  if (url?.startsWith('data:')) {
    warn(`Skipping ${basename(file)}: inline source maps are not supported. Use external or hidden source maps.`);
    return undefined;
  }
  if (url && !/^[a-z][a-z\d+.-]*:/i.test(url) && !url.startsWith('/')) {
    try { candidate = join(dirname(file), decodeURIComponent(url.split(/[?#]/)[0])); } catch { /* Keep the sibling file. */ }
  }
  const info = await stat(candidate).catch(() => undefined);
  return info?.isFile() ? candidate : undefined;
}

function sourceMappingUrl(code: string): string | undefined {
  const match = /(?:^|\n)[ \t]*\/\/[#@] sourceMappingURL=(\S+)[ \t]*(?:\r?\n[ \t]*\/\/[^\n]*)*\s*$/.exec(code);
  return match?.[1];
}

async function walk(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(path));
    else if (entry.isFile()) files.push(path);
  }
  return files.sort();
}
