import { uploadFiles, type UploadOptions } from './upload.js';
import type { SourceFile } from './files.js';

/** Options shared by the Vite, Rollup, webpack, and esbuild plugins. */
export interface PluginOptions {
  /** The TraceSpider server. Defaults to `TRACESPIDER_URL`. */
  url?: string;
  /** The project ID. Defaults to `TRACESPIDER_PROJECT`. */
  project?: string;
  /** The release name the SDK reports. Defaults to `TRACESPIDER_RELEASE`. */
  release?: string;
  /** An API token with the `artifact:write` scope. Defaults to `TRACESPIDER_TOKEN`. */
  authToken?: string;
  /** The URL path the build is served under. Vite and webpack default to `base` and `output.publicPath`. */
  urlPrefix?: string;
  /** Adds debug IDs to the generated scripts and maps. Defaults to `true`. */
  inject?: boolean;
  /**
   * Uploads the maps after the build. By default maps are uploaded when the server, project, release, and token are
   * all set, and skipped with a note otherwise. Set `true` to fail the build when a setting is missing.
   */
  upload?: boolean;
  /** Deletes the map files after a successful upload so they are not deployed. Defaults to `false`. */
  deleteAfterUpload?: boolean;
  /** Fails the build when an upload fails. Defaults to `false`, which only logs the error. */
  failOnError?: boolean;
  /** Hides informational messages. Warnings and errors are still shown. */
  silent?: boolean;
}

export const PLUGIN_NAME = 'tracespider';

/** Resolves the upload settings, or explains why the upload is skipped. Throws when `upload: true` lacks a setting. */
export function uploadSettings(options: PluginOptions, urlPrefix?: string): { settings?: UploadOptions; skipped?: string } {
  if (options.upload === false) return {};
  const settings = {
    url: options.url ?? process.env.TRACESPIDER_URL ?? '',
    project: options.project ?? process.env.TRACESPIDER_PROJECT ?? '',
    release: options.release ?? process.env.TRACESPIDER_RELEASE ?? '',
    authToken: options.authToken ?? process.env.TRACESPIDER_TOKEN ?? '',
    urlPrefix: options.urlPrefix ?? urlPrefix,
    deleteAfterUpload: options.deleteAfterUpload,
  };
  const missing = [['url', 'TRACESPIDER_URL'], ['project', 'TRACESPIDER_PROJECT'], ['release', 'TRACESPIDER_RELEASE'], ['authToken', 'TRACESPIDER_TOKEN']]
    .filter(([key]) => !settings[key as keyof typeof settings]).map(([key, env]) => `${key} (${env})`);
  if (!missing.length) return { settings };
  const message = `source map upload skipped, missing ${missing.join(', ')}`;
  if (options.upload === true) throw new Error(`[${PLUGIN_NAME}] ${message}`);
  return { skipped: message };
}

/** Uploads after a build and reports the outcome. Errors fail the build only with `failOnError`. */
export async function uploadAfterBuild(files: SourceFile[], options: PluginOptions, urlPrefix?: string): Promise<void> {
  const { settings, skipped } = uploadSettings(options, urlPrefix);
  if (skipped) { if (!options.silent) console.info(`[${PLUGIN_NAME}] ${skipped}`); return; }
  if (!settings || !files.length) return;
  try {
    const results = await uploadFiles(files, { ...settings, warn: (message) => console.warn(`[${PLUGIN_NAME}] ${message}`) });
    if (!options.silent) console.info(`[${PLUGIN_NAME}] uploaded ${results.length} source map${results.length === 1 ? '' : 's'} for release ${settings.release}`);
  } catch (error) {
    if (options.failOnError) throw error;
    console.error(`[${PLUGIN_NAME}] ${(error as Error).message}`);
  }
}

/** A public path such as Vite's `base` or webpack's `publicPath`, when it is a fixed path or URL. */
export function publicPathPrefix(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value === 'auto' || value.startsWith('.')) return undefined;
  return value;
}
