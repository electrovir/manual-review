import {assert} from '@augment-vir/assert';
import {type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {pullRequestShape, PullRequestState, type GitForge} from 'forge-adapter';
import {mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {RepoGit} from '../git/repo-git.js';
import {createFakeSshConfig, createTestRepo, withGitConfig} from '../git/test-repo.mock.js';
import {
    ensurePullRequestCopy,
    getCommonGitDir,
    listReviewCopies,
    openPullRequestRepo,
    readReviewCopyPrUrl,
    removeMergedReviewCopies,
} from './review-copies.js';

function createRepoWithCopiesDir() {
    const repo = createTestRepo();
    repo.write({
        'a.txt': 'a\n',
    });
    repo.commitAll('base');
    /** Real, so it matches the paths git prints. */
    const reviewCopiesDir = realpathSync(mkdtempSync(join(tmpdir(), 'manual-review-copies-')));
    function cleanup() {
        repo.cleanup();
        rmSync(reviewCopiesDir, {
            recursive: true,
            force: true,
        });
    }
    return {
        repo,
        reviewCopiesDir,
        cleanup,
    };
}

const prParams = {
    owner: 'example',
    repoName: 'widget',
    pullRequestNumber: 7,
    prUrl: 'https://example.com/example/widget/pull/7',
} as const;

describe(ensurePullRequestCopy.name, () => {
    it('creates a marked detached copy once and reuses it', async () => {
        const {repo, reviewCopiesDir, cleanup} = createRepoWithCopiesDir();
        try {
            const path = await ensurePullRequestCopy({
                git: repo.git,
                reviewCopiesDir,
                ...prParams,
            });
            const reusedPath = await ensurePullRequestCopy({
                git: repo.git,
                reviewCopiesDir,
                ...prParams,
            });

            assert.deepEquals(
                {
                    path,
                    reusedPath,
                    prUrl: await readReviewCopyPrUrl(new RepoGit(path)),
                    mainPrUrl: await readReviewCopyPrUrl(repo.git),
                    copies: await listReviewCopies({
                        git: repo.git,
                        reviewCopiesDir,
                    }),
                },
                {
                    path: join(reviewCopiesDir, 'example', 'widget', '7'),
                    reusedPath: join(reviewCopiesDir, 'example', 'widget', '7'),
                    prUrl: prParams.prUrl,
                    mainPrUrl: undefined,
                    copies: [
                        {
                            path: join(reviewCopiesDir, 'example', 'widget', '7'),
                            branch: undefined,
                            prUrl: prParams.prUrl,
                        },
                    ],
                },
            );
        } finally {
            cleanup();
        }
    });

    it('makes a copy in an empty folder that sits inside another repo', async () => {
        const {repo, cleanup} = createRepoWithCopiesDir();
        try {
            const reviewCopiesDir = join(repo.dir, 'copies');
            mkdirSync(join(reviewCopiesDir, 'example', 'widget', '7'), {
                recursive: true,
            });
            const path = await ensurePullRequestCopy({
                git: repo.git,
                reviewCopiesDir,
                ...prParams,
            });

            assert.deepEquals(
                {
                    copyRoot: new RepoGit(path)
                        .run([
                            'rev-parse',
                            '--show-toplevel',
                        ])
                        .trim(),
                    mainPrUrl: await readReviewCopyPrUrl(repo.git),
                },
                {
                    copyRoot: path,
                    mainPrUrl: undefined,
                },
            );
        } finally {
            cleanup();
        }
    });

    it('refuses a folder holding files that are not a checkout, and unsafe names', async () => {
        const {repo, reviewCopiesDir, cleanup} = createRepoWithCopiesDir();
        try {
            const path = join(reviewCopiesDir, 'example', 'widget', '7');
            mkdirSync(path, {
                recursive: true,
            });
            writeFileSync(join(path, 'keep.txt'), 'mine\n');

            await assert.throws(
                ensurePullRequestCopy({
                    git: repo.git,
                    reviewCopiesDir,
                    ...prParams,
                }),
                {
                    matchConstructor: ManualReviewError,
                },
            );
            await assert.throws(
                ensurePullRequestCopy({
                    git: repo.git,
                    reviewCopiesDir,
                    ...prParams,
                    owner: '..',
                }),
                {
                    matchConstructor: ManualReviewError,
                },
            );
        } finally {
            cleanup();
        }
    });
});

describe(removeMergedReviewCopies.name, () => {
    it('removes merged copies with their branches and keeps the rest', async () => {
        const {repo, reviewCopiesDir, cleanup} = createRepoWithCopiesDir();
        try {
            const urls = {
                merged: 'https://example.com/example/widget/pull/1',
                open: 'https://example.com/example/widget/pull/2',
                missing: 'https://example.com/example/widget/pull/3',
                mergedWithDraft: 'https://example.com/example/widget/pull/4',
            } as const;
            const paths = await Promise.all(
                [
                    urls.merged,
                    urls.open,
                    urls.missing,
                    urls.mergedWithDraft,
                ].map(async (prUrl, index) => {
                    const path = await ensurePullRequestCopy({
                        git: repo.git,
                        reviewCopiesDir,
                        ...prParams,
                        pullRequestNumber: index + 1,
                        prUrl,
                    });
                    new RepoGit(path).run([
                        'checkout',
                        '--quiet',
                        '-b',
                        `review__branch-${index + 1}`,
                    ]);
                    return path;
                }),
            );

            const forge: SelectFrom<GitForge, {getPullRequest: true}> = {
                getPullRequest(params) {
                    const url = 'url' in params ? params.url : undefined;
                    if (url === urls.missing) {
                        return Promise.reject(new Error('not found'));
                    }
                    return Promise.resolve({
                        ...pullRequestShape.default,
                        state:
                            url === urls.merged || url === urls.mergedWithDraft
                                ? PullRequestState.Merged
                                : PullRequestState.Open,
                    });
                },
            };
            new RepoGit(paths[3] || '').writeFile({
                path: 'a.txt',
                contents: '// pr: not posted yet\na\n',
            });
            const removed = await removeMergedReviewCopies({
                git: repo.git,
                reviewCopiesDir,
                forge,
            });

            assert.deepEquals(
                {
                    removed,
                    remaining: (
                        await listReviewCopies({
                            git: repo.git,
                            reviewCopiesDir,
                        })
                    ).map(({prUrl}) => prUrl),
                    hasMergedBranch: repo.git.isSuccess([
                        'show-ref',
                        '--verify',
                        '--quiet',
                        'refs/heads/review__branch-1',
                    ]),
                },
                {
                    removed: [
                        {
                            path: paths[0] || '',
                            prUrl: urls.merged,
                        },
                    ],
                    remaining: [
                        urls.open,
                        urls.missing,
                        urls.mergedWithDraft,
                    ],
                    hasMergedBranch: false,
                },
            );
        } finally {
            cleanup();
        }
    });

    it('keeps a copy with an empty marker and one git refuses to remove', async () => {
        const {repo, reviewCopiesDir, cleanup} = createRepoWithCopiesDir();
        try {
            const [
                unmarkedPath,
                lockedPath,
            ] = await Promise.all(
                [
                    1,
                    2,
                ].map(async (pullRequestNumber) => {
                    return await ensurePullRequestCopy({
                        git: repo.git,
                        reviewCopiesDir,
                        ...prParams,
                        pullRequestNumber,
                    });
                }),
            );
            assert.isDefined(unmarkedPath);
            assert.isDefined(lockedPath);
            writeFileSync(join(new RepoGit(unmarkedPath).gitDir(), 'manual-review-pr-url'), '\n');
            repo.git.run([
                'worktree',
                'lock',
                lockedPath,
            ]);
            const removed = await removeMergedReviewCopies({
                git: repo.git,
                reviewCopiesDir,
                forge: {
                    getPullRequest() {
                        return Promise.resolve({
                            ...pullRequestShape.default,
                            state: PullRequestState.Merged,
                        });
                    },
                },
            });

            assert.deepEquals(
                {
                    removed,
                    remaining: (
                        await listReviewCopies({
                            git: repo.git,
                            reviewCopiesDir,
                        })
                    ).map(({path}) => path),
                },
                {
                    removed: [],
                    remaining: [
                        unmarkedPath,
                        lockedPath,
                    ],
                },
            );
        } finally {
            cleanup();
        }
    });
});

describe(listReviewCopies.name, () => {
    it('finds nothing in a folder that does not exist yet', async () => {
        const {repo, reviewCopiesDir, cleanup} = createRepoWithCopiesDir();
        try {
            repo.git.run([
                'worktree',
                'add',
                '--quiet',
                '--detach',
                join(reviewCopiesDir, 'elsewhere'),
                'HEAD',
            ]);
            assert.deepEquals(
                await listReviewCopies({
                    git: repo.git,
                    reviewCopiesDir: join(reviewCopiesDir, 'not', 'made', 'yet'),
                }),
                [],
            );
        } finally {
            cleanup();
        }
    });
});

describe(getCommonGitDir.name, () => {
    it("finds the repo's git dir from a copy, and from a worktree of a bare repo whose worktree config overrides core.bare", async () => {
        const {repo, reviewCopiesDir, cleanup} = createRepoWithCopiesDir();
        const barePath = join(reviewCopiesDir, 'bare.git');
        try {
            const copyPath = await ensurePullRequestCopy({
                git: repo.git,
                reviewCopiesDir,
                ...prParams,
            });
            repo.git.run([
                'clone',
                '--quiet',
                '--bare',
                repo.dir,
                barePath,
            ]);
            const bareWorktreePath = join(reviewCopiesDir, 'bare-worktree');
            new RepoGit(barePath).run([
                'worktree',
                'add',
                '--quiet',
                '--detach',
                bareWorktreePath,
                'HEAD',
            ]);

            new RepoGit(barePath).run([
                'config',
                'extensions.worktreeConfig',
                'true',
            ]);
            new RepoGit(barePath).run([
                'config',
                '--worktree',
                'core.bare',
                'false',
            ]);

            assert.deepEquals(
                {
                    fromCopy: getCommonGitDir(new RepoGit(copyPath)),
                    fromBareWorktree: getCommonGitDir(new RepoGit(bareWorktreePath)),
                },
                {
                    fromCopy: realpathSync(join(repo.dir, '.git')),
                    fromBareWorktree: barePath,
                },
            );
        } finally {
            cleanup();
        }
    });
});

describe(openPullRequestRepo.name, () => {
    it("uses the checkout it runs in when that is the pull request's repo", async () => {
        const {repo, reviewCopiesDir, cleanup} = createRepoWithCopiesDir();
        try {
            repo.git.run([
                'remote',
                'add',
                'origin',
                'git@example.com:example/widget.git',
            ]);
            const fromPullRequestUrl = await openPullRequestRepo({
                pullRequestUrl: prParams.prUrl,
                dir: repo.dir,
                reviewCopiesDir,
            });
            const fromOtherUrl = await openPullRequestRepo({
                pullRequestUrl: 'https://example.com/example/other',
                dir: repo.dir,
                reviewCopiesDir,
            });

            assert.deepEquals(
                {
                    fromPullRequestUrl: fromPullRequestUrl.repoDir,
                    fromOtherUrl: fromOtherUrl.repoDir,
                    reviewCopiesDir: readdirSync(reviewCopiesDir),
                },
                {
                    fromPullRequestUrl: realpathSync(repo.dir),
                    fromOtherUrl: realpathSync(repo.dir),
                    reviewCopiesDir: [],
                },
            );
        } finally {
            cleanup();
        }
    });

    it('clones the repo once from outside it, and the clone is not a review copy', async () => {
        const {repo, reviewCopiesDir, cleanup} = createRepoWithCopiesDir();
        try {
            const clone = await withGitConfig(
                createFakeSshConfig({
                    repoDir: repo.dir,
                    owner: prParams.owner,
                    name: prParams.repoName,
                    servedDir: join(repo.git.gitDir(), 'served'),
                }),
                async () => {
                    return await openPullRequestRepo({
                        pullRequestUrl: prParams.prUrl,
                        dir: reviewCopiesDir,
                        reviewCopiesDir,
                    });
                },
            );
            /** The stand-in `ssh` is gone, so this would fail if it cloned again. */
            const reopened = await openPullRequestRepo({
                pullRequestUrl: prParams.prUrl,
                dir: reviewCopiesDir,
                reviewCopiesDir,
            });
            const copyPath = await ensurePullRequestCopy({
                git: clone,
                reviewCopiesDir,
                ...prParams,
            });

            assert.deepEquals(
                {
                    clonePath: clone.repoDir,
                    reopenedPath: reopened.repoDir,
                    cloneHead: clone.headSha(),
                    cloneFiles: readdirSync(clone.repoDir),
                    copies: (
                        await listReviewCopies({
                            git: clone,
                            reviewCopiesDir,
                        })
                    ).map(({path}) => path),
                },
                {
                    clonePath: join(reviewCopiesDir, 'example', 'widget', 'clone'),
                    reopenedPath: join(reviewCopiesDir, 'example', 'widget', 'clone'),
                    cloneHead: repo.git.headSha(),
                    cloneFiles: [
                        '.git',
                    ],
                    copies: [
                        copyPath,
                    ],
                },
            );
        } finally {
            cleanup();
        }
    });

    it("falls back to HTTPS from another repo's checkout, and says why when that fails too", async () => {
        const {repo, reviewCopiesDir, cleanup} = createRepoWithCopiesDir();
        const otherRepo = createTestRepo();
        const httpsUrl = 'https://example.com/example/widget.git';
        try {
            otherRepo.git.run([
                'remote',
                'add',
                'origin',
                'git@example.com:example/other.git',
            ]);
            await assert.throws(
                withGitConfig(
                    {
                        'core.sshCommand': 'false',
                        [`url.${join(reviewCopiesDir, 'missing')}.insteadOf`]: httpsUrl,
                    },
                    async () => {
                        return await openPullRequestRepo({
                            pullRequestUrl: prParams.prUrl,
                            dir: otherRepo.dir,
                            reviewCopiesDir,
                        });
                    },
                ),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: "Couldn't clone example/widget over SSH or HTTPS.",
                },
            );
            const clone = await withGitConfig(
                {
                    'core.sshCommand': 'false',
                    [`url.${repo.dir}.insteadOf`]: httpsUrl,
                },
                async () => {
                    return await openPullRequestRepo({
                        pullRequestUrl: prParams.prUrl,
                        dir: otherRepo.dir,
                        reviewCopiesDir,
                    });
                },
            );

            assert.deepEquals(
                {
                    clonePath: clone.repoDir,
                    cloneHead: clone.headSha(),
                },
                {
                    clonePath: join(reviewCopiesDir, 'example', 'widget', 'clone'),
                    cloneHead: repo.git.headSha(),
                },
            );
        } finally {
            cleanup();
            otherRepo.cleanup();
        }
    });
});
