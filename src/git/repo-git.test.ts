import {assert} from '@augment-vir/assert';
import {wait} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {spawn} from 'node:child_process';
import {chmodSync, existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RepoGit} from './repo-git.js';
import {createTestRepo} from './test-repo.mock.js';

class QuickRetryGit extends RepoGit {
    protected override readonly indexLockRetryCount = 2;
    protected override readonly indexLockRetryDelay = {
        milliseconds: 1,
    };
}

describe(RepoGit.name, () => {
    it('retries while another process holds the index lock', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'a\n',
            });
            const lockPath = repo.git.resolvePath('.git/index.lock');
            repo.git.writeFile({
                path: '.git/index.lock',
                contents: '',
            });
            /** Releases the lock after the first retry has already failed. */
            const releaser = spawn(
                '/bin/sh',
                [
                    '-c',
                    `sleep 0.6; rm "${lockPath}"`,
                ],
                {
                    stdio: 'ignore',
                },
            );
            await wait({
                milliseconds: 50,
            });

            repo.git.run([
                'add',
                'a.txt',
            ]);

            assert.deepEquals(repo.stagedFiles(), [
                'a.txt',
            ]);
            releaser.kill();
        } finally {
            repo.cleanup();
        }
    });

    it('gives up on an index lock that is never released', () => {
        const repo = createTestRepo();
        repo.write({
            'a.txt': 'a\n',
        });
        repo.git.writeFile({
            path: '.git/index.lock',
            contents: '',
        });

        try {
            assert.throws(
                () => {
                    return new QuickRetryGit(repo.git.repoDir).run([
                        'add',
                        'a.txt',
                    ]);
                },
                {
                    matchMessage: 'index.lock',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('throws a failure that is not about the index lock', () => {
        const repo = createTestRepo();

        try {
            assert.throws(
                () => {
                    return repo.git.run([
                        'rev-parse',
                        '--verify',
                        'missing-ref',
                    ]);
                },
                {
                    matchMessage: 'git rev-parse --verify missing-ref failed',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('finds the objects a repo holds and stores new blobs', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'a\n',
            });
            const head = repo.commitAll('first');

            assert.deepEquals(
                [
                    repo.git.objectExists(`${head}^{commit}`),
                    repo.git.objectExists(`${head}:a.txt`),
                    repo.git.objectExists(`${head}:missing.txt`),
                    repo.git.run([
                        'cat-file',
                        'blob',
                        repo.git.writeBlob('stored\n'),
                    ]),
                ],
                [
                    true,
                    true,
                    false,
                    'stored\n',
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('reads the git dir files of a linked worktree, whose git paths are absolute', () => {
        const repo = createTestRepo();
        const worktreeDir = mkdtempSync(join(tmpdir(), 'manual-review-worktree-'));
        try {
            repo.write({
                'a.txt': 'a\n',
            });
            repo.commitAll('first');
            repo.git.run([
                'worktree',
                'add',
                '--quiet',
                '-b',
                'other',
                worktreeDir,
            ]);
            const worktree = new RepoGit(worktreeDir);
            const headPath = worktree
                .run([
                    'rev-parse',
                    '--git-path',
                    'HEAD',
                ])
                .trim();

            assert.deepEquals(
                [
                    worktree.fileExists(headPath),
                    worktree.readFile(headPath),
                ],
                [
                    true,
                    'ref: refs/heads/other\n',
                ],
            );
        } finally {
            rmSync(worktreeDir, {
                recursive: true,
                force: true,
            });
            repo.cleanup();
        }
    });

    it("never runs the repo's hooks", () => {
        const repo = createTestRepo();
        try {
            repo.git.run([
                'config',
                'core.hooksPath',
                '.hooks',
            ]);
            repo.write({
                '.hooks/post-commit': '#!/bin/sh\ntouch hook-ran\n',
            });
            chmodSync(repo.git.resolvePath('.hooks/post-commit'), 0o755);
            repo.commitAll('first');

            assert.isFalse(existsSync(repo.git.resolvePath('hook-ran')));
        } finally {
            repo.cleanup();
        }
    });

    it('reports a failure to start git, which has no stderr', () => {
        assert.throws(
            () => {
                return new RepoGit(join(tmpdir(), 'manual-review-missing-dir')).run([
                    'status',
                ]);
            },
            {
                matchMessage: 'ENOENT',
            },
        );
    });
});
