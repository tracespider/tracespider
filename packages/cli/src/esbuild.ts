import { existsSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import type { SourceFile } from './files.js';
import { injectFiles } from './inject.js';
import { PLUGIN_NAME, publicPathPrefix, uploadAfterBuild, uploadSettings, type PluginOptions } from './plugin.js';

export type { PluginOptions } from './plugin.js';

interface BuildOptions {
  metafile?: boolean;
  sourcemap?: boolean | 'linked' | 'inline' | 'external' | 'both';
  write?: boolean;
  outdir?: string;
  outfile?: string;
  absWorkingDir?: string;
  publicPath?: string;
}
interface BuildResult { errors: unknown[]; metafile?: { outputs: Record<string, unknown> } }

export interface TraceSpiderEsbuildPlugin {
  name: string;
  setup(build: { initialOptions: BuildOptions; onEnd(callback: (result: BuildResult) => Promise<void>): void }): void;
}

const SCRIPT = /\.[cm]?js$/;

/**
 * An esbuild plugin that adds debug IDs to the written scripts and source maps and uploads the maps after each build.
 * Requires `sourcemap: true`, `'linked'`, or `'external'`, and `write` left at its default.
 */
export function tracespiderEsbuild(options: PluginOptions = {}): TraceSpiderEsbuildPlugin {
  return {
    name: PLUGIN_NAME,
    setup(build) {
      const initial = build.initialOptions;
      uploadSettings(options);
      initial.metafile = true;
      const sourcemap = initial.sourcemap;
      if (sourcemap !== true && sourcemap !== 'linked' && sourcemap !== 'external') {
        console.warn(`[${PLUGIN_NAME}] sourcemap ${JSON.stringify(sourcemap ?? false)} does not write an external source map that can be updated. Use 'external' or true.`);
        return;
      }
      build.onEnd(async (result) => {
        if (result.errors.length || !result.metafile) return;
        if (initial.write === false) { console.warn(`[${PLUGIN_NAME}] write: false is not supported; no files were processed`); return; }
        const cwd = initial.absWorkingDir ?? process.cwd();
        const root = initial.outdir ? resolve(cwd, initial.outdir) : initial.outfile ? dirname(resolve(cwd, initial.outfile)) : cwd;
        const outputs = new Set(Object.keys(result.metafile.outputs).map((path) => resolve(cwd, path)));
        const files: SourceFile[] = [...outputs]
          .filter((file) => SCRIPT.test(file) && outputs.has(`${file}.map`) && existsSync(`${file}.map`))
          .map((file) => ({ file, map: `${file}.map`, name: relative(root, file).split(sep).join('/') }));
        if (options.inject !== false) await injectFiles(files, { warn: (message) => console.warn(`[${PLUGIN_NAME}] ${message}`) });
        await uploadAfterBuild(files, options, publicPathPrefix(initial.publicPath));
      });
    },
  };
}

export default tracespiderEsbuild;
