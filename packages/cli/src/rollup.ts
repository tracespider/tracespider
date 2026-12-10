import { dirname, join, resolve } from 'node:path';
import { injectDebugId } from './debug-id.js';
import type { SourceFile } from './files.js';
import { PLUGIN_NAME, uploadAfterBuild, uploadSettings, type PluginOptions } from './plugin.js';

export type { PluginOptions } from './plugin.js';

/** The parts of a Rollup output chunk the plugin reads. Rolldown and Vite use the same shape. */
interface OutputChunk {
  type: 'chunk';
  fileName: string;
  code: string;
  map?: { mappings: string } | null;
  sourcemapFileName?: string | null;
}
interface OutputAsset { type: 'asset'; fileName: string; source: string | Uint8Array }
type OutputBundle = Record<string, OutputChunk | OutputAsset>;
interface OutputOptions { dir?: string; file?: string }

export interface TraceSpiderRollupPlugin {
  name: string;
  buildStart(): void;
  generateBundle: { order: 'pre'; handler(this: unknown, outputOptions: OutputOptions, bundle: OutputBundle): void };
  writeBundle: { sequential: true; order: 'post'; handler(this: unknown, outputOptions: OutputOptions, bundle: OutputBundle): Promise<void> };
}

interface Hooks { urlPrefix?: () => string | undefined; skip?: (context: unknown) => boolean }

/**
 * Adds debug IDs to the emitted chunks and their source maps, and uploads the maps when the bundle is written.
 * Enable `output.sourcemap` (`'hidden'` keeps the maps out of the deployed scripts).
 */
export function tracespiderRollup(options: PluginOptions = {}): TraceSpiderRollupPlugin {
  return createRollupPlugin(options, {});
}

export default tracespiderRollup;

export function createRollupPlugin(options: PluginOptions, hooks: Hooks): TraceSpiderRollupPlugin {
  let warnedInline = false;
  return {
    name: PLUGIN_NAME,
    buildStart() {
      // Fails fast when `upload: true` is missing a setting, before the build does any work.
      uploadSettings(options);
    },
    generateBundle: {
      // Runs before other plugins so integrity hashes and HTML that other plugins compute see the final scripts.
      order: 'pre',
      handler(_outputOptions, bundle) {
        if (options.inject === false || hooks.skip?.(this)) return;
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk' || !chunk.map) continue;
          const asset = chunk.sourcemapFileName ? bundle[chunk.sourcemapFileName] : undefined;
          if (asset?.type !== 'asset') {
            if (!warnedInline) console.warn(`[${PLUGIN_NAME}] inline source maps are not supported; use output.sourcemap 'hidden' or true`);
            warnedInline = true;
            continue;
          }
          try {
            const output = injectDebugId(chunk.code, typeof asset.source === 'string' ? asset.source : Buffer.from(asset.source).toString('utf8'));
            if (!output.injected || !output.map) continue;
            const map = JSON.parse(output.map) as { mappings: string };
            chunk.code = output.code;
            asset.source = output.map;
            // Plugins that run later combine their own changes with `chunk.map`, so it must match the new code.
            Object.assign(chunk.map, { mappings: map.mappings, debug_id: output.debugId, debugId: output.debugId });
          } catch (error) {
            console.warn(`[${PLUGIN_NAME}] skipping ${chunk.fileName}: ${(error as Error).message}`);
          }
        }
      },
    },
    writeBundle: {
      sequential: true,
      order: 'post',
      async handler(outputOptions, bundle) {
        if (hooks.skip?.(this)) return;
        const directory = resolve(outputOptions.dir ?? (outputOptions.file ? dirname(outputOptions.file) : '.'));
        const files: SourceFile[] = [];
        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== 'chunk' || !chunk.sourcemapFileName || bundle[chunk.sourcemapFileName]?.type !== 'asset') continue;
          files.push({ file: join(directory, chunk.fileName), map: join(directory, chunk.sourcemapFileName), name: chunk.fileName });
        }
        await uploadAfterBuild(files, options, hooks.urlPrefix?.());
      },
    },
  };
}
