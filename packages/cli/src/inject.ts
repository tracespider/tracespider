import { readFile, writeFile } from 'node:fs/promises';
import { injectDebugId } from './debug-id.js';
import { findSourceFiles, type SourceFile } from './files.js';

export interface InjectOptions {
  /** Reports what would change without writing files. */
  dryRun?: boolean;
  /** Receives warnings about skipped files. Defaults to `console.warn`. */
  warn?: (message: string) => void;
}

export interface InjectResult {
  file: string;
  map: string;
  name: string;
  debugId: string;
  /** False when the file already had a debug ID. */
  injected: boolean;
}

/** Adds debug IDs to every JavaScript file with an external source map in the given files and directories. */
export async function injectDebugIds(paths: string[], options: InjectOptions = {}): Promise<InjectResult[]> {
  const warn = options.warn ?? console.warn;
  return injectFiles(await findSourceFiles(paths, warn), options);
}

/** Adds debug IDs to the given script and map pairs. Files that cannot be read or parsed are skipped with a warning. */
export async function injectFiles(files: SourceFile[], options: InjectOptions = {}): Promise<InjectResult[]> {
  const warn = options.warn ?? console.warn;
  const results: InjectResult[] = [];
  for (const source of files) {
    try {
      const [code, map] = await Promise.all([readFile(source.file, 'utf8'), readFile(source.map, 'utf8')]);
      const output = injectDebugId(code, map);
      if (!options.dryRun) {
        if (output.code !== code) await writeFile(source.file, output.code);
        if (output.map !== undefined && output.map !== map) await writeFile(source.map, output.map);
      }
      results.push({ ...source, debugId: output.debugId, injected: output.injected });
    } catch (error) {
      warn(`Skipping ${source.name}: ${(error as Error).message}`);
    }
  }
  return results;
}
