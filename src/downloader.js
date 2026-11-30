/*
 * RepoZip - turns a selection of repository paths into a ZIP Blob.
 */
(function (root) {
  'use strict';

  const DEFAULT_CONCURRENCY = 6;
  const ZIP_MAX_ENTRIES = 0xffff;

  function lib() {
    return root.RepoZip;
  }

  /** Runs `worker` over `items` with at most `limit` in flight; stops scheduling after the first failure. */
  async function mapPool(items, limit, worker, signal) {
    const results = new Array(items.length);
    let next = 0;
    let failed = false;
    const run = async () => {
      while (!failed && next < items.length) {
        if (signal?.aborted) throw lib().GitHub.abortError();
        const index = next++;
        try {
          results[index] = await worker(items[index], index);
        } catch (err) {
          failed = true;
          throw err;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
    return results;
  }

  function compareStrings(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  /**
   * Expands selected items ({ type: 'tree' | 'blob', path }) into a flat,
   * sorted file list. Paths inside the ZIP are relative to `basePath`.
   */
  async function collectFiles(client, location, items, basePath, onProgress) {
    const { GitHub } = lib();
    const files = new Map();
    const submodules = [];
    const incompleteFolders = [];
    const add = (file) => files.set(file.path, { ...file, zipPath: GitHub.relativePath(file.path, basePath) });

    for (const item of items) {
      if (item.type === 'blob') {
        add({ path: item.path, mode: 0o100644 });
        continue;
      }
      onProgress?.({ phase: 'list', path: item.path, folders: 0 });
      const { entries, incomplete } = await client.listTree(location.owner, location.repo, location.commit, item.path, (folders) =>
        onProgress?.({ phase: 'list', path: item.path, folders }),
      );
      for (const dir of incomplete || []) incompleteFolders.push([item.path, dir].filter(Boolean).join('/') || '/');
      for (const entry of entries) {
        const fullPath = item.path ? `${item.path}/${entry.path}` : entry.path;
        if (entry.type === 'blob') {
          add({ path: fullPath, mode: GitHub.gitModeToUnix(entry.mode), sha: entry.sha, size: entry.size });
        } else if (entry.type === 'commit') {
          submodules.push(fullPath);
        }
      }
    }
    return {
      files: [...files.values()].sort((a, b) => compareStrings(a.zipPath, b.zipPath)),
      submodules,
      incompleteFolders,
    };
  }

  /**
   * Downloads the selected items and builds a ZIP.
   * Resolves to { blob, fileCount, totalBytes, submodules, lfsUnresolved, incompleteFolders }.
   */
  async function createZip({
    client,
    location,
    items,
    basePath = '',
    compress = true,
    concurrency = DEFAULT_CONCURRENCY,
    onProgress,
    confirmLarge,
    signal,
  }) {
    const { Zip, GitHub } = lib();
    const { files, submodules, incompleteFolders } = await collectFiles(client, location, items, basePath, onProgress);
    if (!files.length) {
      throw new GitHub.RepoZipError(
        submodules.length
          ? 'The selection only contains submodules, which live in other repositories.'
          : 'There are no files to download in the selection.',
        { code: 'empty' },
      );
    }
    if (files.length > ZIP_MAX_ENTRIES) {
      throw new Zip.ZipLimitError(
        `${files.length.toLocaleString()} files is more than a ZIP archive can hold (65,535). Pick a smaller folder.`,
      );
    }

    const knownBytes = files.reduce((sum, file) => sum + (file.size || 0), 0);
    if (confirmLarge && !(await confirmLarge({ fileCount: files.length, totalBytes: knownBytes }))) {
      throw GitHub.abortError();
    }

    const lfsUnresolved = [];
    const date = new Date();
    let done = 0;
    let bytesDone = 0;
    onProgress?.({ phase: 'download', done, total: files.length, bytes: 0, totalBytes: knownBytes });

    const entries = await mapPool(
      files,
      concurrency,
      async (file) => {
        const { bytes, lfsPointer } = await client.fetchFile(location.owner, location.repo, location.commit, file.path, {
          sha: file.sha,
        });
        if (lfsPointer) lfsUnresolved.push(file.path);
        const entry = await Zip.prepareEntry(file.zipPath, bytes, { mode: file.mode, compress, date });
        done++;
        bytesDone += bytes.length;
        onProgress?.({ phase: 'download', done, total: files.length, bytes: bytesDone, totalBytes: knownBytes });
        return entry;
      },
      signal,
    );

    onProgress?.({ phase: 'zip', total: files.length });
    const writer = new Zip.ZipWriter();
    for (const entry of entries) writer.add(entry);
    return {
      blob: writer.toBlob(),
      fileCount: files.length,
      totalBytes: bytesDone,
      submodules,
      lfsUnresolved,
      incompleteFolders,
    };
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, bytes | 0)} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
  }

  const api = { createZip, collectFiles, mapPool, formatBytes };
  root.RepoZip = Object.assign(root.RepoZip || {}, { Downloader: api });
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
