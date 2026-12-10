import { join, resolve } from 'node:path';
import { debugIdFromContent, debugIdSnippet, insertionOffset, readDebugId, withDebugId } from './debug-id.js';
import type { SourceFile } from './files.js';
import { PLUGIN_NAME, publicPathPrefix, uploadAfterBuild, uploadSettings, type PluginOptions } from './plugin.js';

export type { PluginOptions } from './plugin.js';

interface Source { source(): string | Buffer }
interface ReplaceSource extends Source { insert(position: number, text: string): void }
interface AssetInfo { related?: { sourceMap?: string | string[] }; hotModuleReplacement?: boolean }
interface Compilation {
  hooks: { processAssets: { tap(options: { name: string; stage: number }, callback: (assets: Record<string, Source>) => void): void } };
  getAsset(name: string): { source: Source; info: AssetInfo } | undefined;
  getAssets(): ReadonlyArray<{ name: string; info: AssetInfo }>;
  updateAsset(name: string, source: (old: Source) => Source): void;
  outputOptions: { path?: string };
}
interface Compiler {
  webpack?: {
    Compilation: { PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE: number; PROCESS_ASSETS_STAGE_DEV_TOOLING: number };
    sources: { ReplaceSource: new (source: Source) => ReplaceSource; RawSource: new (source: string) => Source };
  };
  options: { devtool?: unknown; output?: { publicPath?: unknown }; plugins?: unknown[] };
  watchMode?: boolean;
  hooks: {
    thisCompilation: { tap(name: string, callback: (compilation: Compilation) => void): void };
    afterEmit: { tapPromise(name: string, callback: (compilation: Compilation) => Promise<void>): void };
  };
}

const SCRIPT = /\.[cm]?js$/;

/**
 * A webpack 5 plugin that adds debug IDs to the emitted scripts and uploads their source maps after emit. Use a
 * `devtool` that writes external maps, such as `'hidden-source-map'` or `'source-map'`. Uploads are skipped in watch mode.
 */
export class TraceSpiderWebpackPlugin {
  constructor(private readonly options: PluginOptions = {}) {}

  /** Typed loosely so the plugin fits any webpack 5 type version without depending on webpack. */
  apply(input: unknown): void {
    const compiler = input as Compiler;
    const webpack = compiler.webpack;
    if (!webpack) throw new Error(`[${PLUGIN_NAME}] the webpack plugin requires webpack 5`);
    uploadSettings(this.options);
    const devtool = compiler.options.devtool;
    const mapPlugin = compiler.options.plugins?.some((plugin) => (plugin as object | null)?.constructor?.name === 'SourceMapDevToolPlugin');
    if (!mapPlugin && (typeof devtool !== 'string' || !devtool.includes('source-map') || devtool.includes('eval') || devtool.includes('inline'))) {
      console.warn(`[${PLUGIN_NAME}] devtool ${JSON.stringify(devtool ?? false)} does not write external source maps. Use 'hidden-source-map'.`);
    }
    if (this.options.inject !== false) {
      compiler.hooks.thisCompilation.tap(PLUGIN_NAME, (compilation) => {
        compilation.hooks.processAssets.tap(
          // After minification, which would drop the comment, and before the source map is generated.
          { name: PLUGIN_NAME, stage: webpack.Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE + 1 },
          (assets) => {
            for (const name of Object.keys(assets)) {
              if (!SCRIPT.test(name) || compilation.getAsset(name)?.info.hotModuleReplacement) continue;
              compilation.updateAsset(name, (old) => {
                const code = text(old);
                if (readDebugId(code)) return old;
                const debugId = debugIdFromContent(code);
                const source = new webpack.sources.ReplaceSource(old);
                source.insert(insertionOffset(code), debugIdSnippet(debugId));
                source.insert(code.length, `${code.endsWith('\n') ? '' : '\n'}//# debugId=${debugId}`);
                return source;
              });
            }
          },
        );
        compilation.hooks.processAssets.tap(
          // After the source maps exist: give each map the debug ID of its script.
          { name: PLUGIN_NAME, stage: webpack.Compilation.PROCESS_ASSETS_STAGE_DEV_TOOLING + 1 },
          (assets) => {
            for (const name of Object.keys(assets)) {
              const asset = SCRIPT.test(name) ? compilation.getAsset(name) : undefined;
              const map = asset && mapName(compilation, name, asset.info);
              const mapAsset = map ? compilation.getAsset(map) : undefined;
              if (!asset || !map || !mapAsset) continue;
              const debugId = readDebugId(text(asset.source));
              if (!debugId) continue;
              try {
                const updated = withDebugId(text(mapAsset.source), debugId);
                compilation.updateAsset(map, () => new webpack.sources.RawSource(updated));
              } catch { /* The upload adds the ID to maps that cannot be parsed here. */ }
            }
          },
        );
      });
    }
    compiler.hooks.afterEmit.tapPromise(PLUGIN_NAME, async (compilation) => {
      if (compiler.watchMode) return;
      const directory = resolve(compilation.outputOptions.path ?? 'dist');
      const files: SourceFile[] = [];
      for (const asset of compilation.getAssets()) {
        if (!SCRIPT.test(asset.name)) continue;
        const map = mapName(compilation, asset.name, asset.info);
        if (map) files.push({ file: join(directory, asset.name), map: join(directory, map), name: asset.name });
      }
      await uploadAfterBuild(files, this.options, publicPathPrefix(compiler.options.output?.publicPath));
    });
  }
}

function mapName(compilation: Compilation, name: string, info: AssetInfo): string | undefined {
  const related = [info.related?.sourceMap ?? []].flat().find((item) => item.endsWith('.map'));
  return related ?? (compilation.getAsset(`${name}.map`) ? `${name}.map` : undefined);
}

function text(source: Source): string {
  const raw = source.source();
  return typeof raw === 'string' ? raw : raw.toString('utf8');
}

export default TraceSpiderWebpackPlugin;
