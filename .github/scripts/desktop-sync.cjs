#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const FORK_OWNED_PATHS = [
  '.github/workflows',
  'README.md',
  'README_ZH.md',
];

// Upstream's document, rebuilt after every merge instead of merged (see below).
const INDEX_HTML = 'index.html';

function synchronize({ cwd = process.cwd(), env = process.env } = {}) {
  function command(executable, args, allowed = [0]) {
    const result = spawnSync(executable, args, {
      cwd,
      env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    if (!allowed.includes(result.status)) {
      throw new Error(`${executable} ${args.join(' ')} failed (${result.status}):\n${result.stderr || result.stdout}`);
    }
    return result;
  }
  const git = (args, allowed) => command('git', args, allowed);
  const hasMerge = () => fs.existsSync(path.resolve(cwd, git(['rev-parse', '--git-path', 'MERGE_HEAD']).stdout.trim()));
  const isForkOwnedPath = (file) => FORK_OWNED_PATHS.some((ownedPath) => file === ownedPath || file.startsWith(`${ownedPath}/`));

  if (git(['status', '--porcelain=v1', '--untracked-files=all']).stdout) {
    throw new Error('Refusing to synchronize a dirty working tree (including untracked files).');
  }
  if (hasMerge()) throw new Error('Refusing to synchronize while a merge is already in progress.');

  const baseSha = git(['rev-parse', 'HEAD']).stdout.trim();
  const branch = env.UPSTREAM_BRANCH || 'main';
  git(['check-ref-format', `refs/heads/${branch}`]);
  const repository = env.UPSTREAM_REPOSITORY || 'DeanChensj/jiangshan-map';
  const remote = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
    ? `https://github.com/${repository}.git`
    : repository;
  const upstreamRef = `refs/remotes/upstream/${branch}`;
  let hashStarted = false;
  let committed = false;

  try {
    git(['fetch', '--no-tags', '--', remote, `refs/heads/${branch}:${upstreamRef}`]);
    const upstreamSha = git(['rev-parse', upstreamRef]).stdout.trim();
    // Upstream's .gitattributes names this driver, so it has to be defined: a named driver
    // without a command line makes git abort the whole merge. What it produces no longer
    // matters, because index.html is rebuilt from upstream's document below.
    git(['config', '--local', 'merge.sync-version.name', 'Jiangshan index.html asset hash auto-merge driver']);
    git(['config', '--local', 'merge.sync-version.driver', 'node scripts/sync_version.js --merge-driver %O %A %B']);
    const merge = git(['merge', '--no-ff', '--no-commit', upstreamRef], [0, 1]);
    const conflicts = git(['diff', '--name-only', '--diff-filter=U', '-z']).stdout.split('\0').filter(Boolean);
    // index.html is rebuilt from upstream's document below, and fork-owned paths are restored below.
    const businessConflicts = conflicts.filter((file) => !isForkOwnedPath(file) && file !== INDEX_HTML);
    if (businessConflicts.length) {
      const message = `Upstream synchronization stopped: unresolved business-file conflicts:\n${businessConflicts.map((file) => `- ${JSON.stringify(file)}`).join('\n')}`;
      if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `## Upstream merge conflicts\n\n${businessConflicts.map((file) => `- \`${JSON.stringify(file)}\``).join('\n')}\n`);
      throw new Error(message);
    }
    if (merge.status !== 0 && conflicts.length === 0) {
      throw new Error(`Git merge failed without resolvable workflow conflicts:\n${merge.stderr || merge.stdout}`);
    }

    // Restoring fork-owned paths removes upstream additions and resolves their conflicts.
    // The fork's pre-merge tree is authoritative for every path in this collection.
    for (const ownedPath of FORK_OWNED_PATHS) {
      const baseFiles = git(['ls-tree', '-r', '--name-only', '-z', baseSha, '--', ownedPath]).stdout;
      const indexedFiles = git(['ls-files', '-z', '--', ownedPath]).stdout;
      if (baseFiles || indexedFiles) {
        git(['restore', `--source=${baseSha}`, '--staged', '--worktree', '--', ownedPath]);
      }
    }
    // index.html is upstream's document with generated hashes, never a merge of two markups.
    // This fork changes only two values in it, and scripts/sync_version.js derives both from the
    // merged files (the js/app.js hash and data-v-narrator), so the merge result is discarded and
    // the file rebuilt from upstream's copy. That covers the driver above as well: it runs the
    // pre-merge hash script against upstream's new document and stopped the sync whenever
    // upstream changed the document and its asset lists together (2026-11-28, 2026-12-03).
    // Fork-specific markup belongs in desktop/prepare.cjs, not here: the next sync replaces it.
    if (git(['ls-tree', '--name-only', upstreamSha, '--', INDEX_HTML]).stdout.trim() !== INDEX_HTML) {
      throw new Error(`Upstream ${branch} no longer has ${INDEX_HTML} (deleted or renamed); take its document manually.`);
    }
    git(['restore', `--source=${upstreamSha}`, '--staged', '--worktree', '--', INDEX_HTML]);
    hashStarted = true;
    command(process.execPath, ['scripts/sync_version.js']);
    git(['add', '--', INDEX_HTML]);
    const changed = git(['diff', '--cached', '--quiet', '--exit-code'], [0, 1]).status === 1;
    if (hasMerge() || changed) {
      git(['commit', '-m', `chore: sync upstream ${branch} (${upstreamSha.slice(0, 12)})`]);
      committed = true;
    }
    const sourceSha = git(['rev-parse', 'HEAD']).stdout.trim();
    const outputs = { source_sha: sourceSha, upstream_sha: upstreamSha };
    if (env.GITHUB_OUTPUT) {
      fs.appendFileSync(env.GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(''));
    }
    return outputs;
  } catch (error) {
    if (!committed) {
      try {
        // Discard only the hash generator's unstaged index.html write, so abort
        // can restore the merge. Startup cleanliness guarantees it is ours.
        if (hashStarted) git(['restore', '--worktree', '--', 'index.html']);
        if (hasMerge()) {
          git(['merge', '--abort']);
        } else if (hashStarted) {
          git(['restore', `--source=${baseSha}`, '--staged', '--worktree', '--', 'index.html']);
        }
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `${error.message}\nRollback failed: ${rollbackError.message}`);
      }
    }
    throw error;
  }
}

if (require.main === module) {
  try {
    const outputs = synchronize();
    console.log(`Synchronized ${outputs.upstream_sha}; source ${outputs.source_sha}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { synchronize };
