import {assert} from '@augment-vir/assert';
import {getObjectTypedValues, type PartialWithUndefined} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {
    PullRequestInclude,
    pullRequestIncludeShapes,
    pullRequestShape,
    ViewerReviewAction,
} from 'forge-adapter';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, relative, resolve} from 'node:path';
import {type ManualReviewRulesConfig} from '../config/config-shapes.js';
import {
    ManualReviewError,
    ManualReviewErrorReason,
    manualReviewExitCodes,
} from '../errors/manual-review.error.js';
import {RepoGit} from '../git/repo-git.js';
import {createTestRepo} from '../git/test-repo.mock.js';
import {
    checkOutReviewBranch,
    createReviewSession,
    pointOriginAtForge,
} from '../review-actions/review-session.mock.js';
import {type ManualReviewOptions} from '../session/load-session.js';
import {runManualReviewCli} from './cli.js';

const cliScriptPath = resolve(import.meta.dirname, 'cli.script.ts');

/** Runs the CLI in a child process with no terminal, so prompts can't open. */
function runCli({args, cwd}: Readonly<{args: ReadonlyArray<string>; cwd: string}>) {
    const output = spawnSync(
        process.execPath,
        [
            '--import',
            import.meta.resolve('tsx'),
            cliScriptPath,
            ...args,
        ],
        {
            cwd,
            encoding: 'utf8',
            stdio: [
                'ignore',
                'pipe',
                'pipe',
            ],
        },
    );
    return {
        exitCode: output.status,
        output: `${output.stdout}${output.stderr}`,
    };
}

/** A review session whose `origin` is found as a forge, and a way to run the CLI against it. */
function createCliReview({
    rulesConfig = {},
    headFiles,
}: PartialWithUndefined<{
    rulesConfig: Readonly<ManualReviewRulesConfig>;
    headFiles: Readonly<Record<string, string>>;
}> = {}) {
    const review = createReviewSession({
        headFiles,
    });
    pointOriginAtForge(review);
    const options = {
        repoDir: review.work.dir,
        forge: review.forge,
        rulesConfig,
        userConfig: {
            reviewCopiesDir: review.session.userConfig.reviewCopiesDir,
        },
    };

    async function run(
        args: ReadonlyArray<string>,
        optionsOverride: Readonly<ManualReviewOptions> = {},
    ) {
        await runManualReviewCli({
            rawArgs: args,
            importMeta: {
                filename: cliScriptPath,
            },
            options: {
                ...options,
                ...optionsOverride,
            },
        });
    }

    return {
        review,
        run,
        /** Where `start` and `here` put pull request #7's review copy. */
        copyPath: join(
            review.session.userConfig.reviewCopiesDir,
            review.forge.repo.owner,
            review.forge.repo.name,
            '7',
        ),
    };
}

/** The session's pull request as a search result that waits on the reviewer. */
function createReviewRequest(review: Readonly<ReturnType<typeof createReviewSession>>) {
    return {
        ...pullRequestShape.default,
        ...pullRequestIncludeShapes[PullRequestInclude.Reviews].default,
        ...pullRequestIncludeShapes[PullRequestInclude.ReadyAt].default,
        ...review.pullRequest,
        viewerReviewStatus: {
            ...pullRequestIncludeShapes[PullRequestInclude.Reviews].default.viewerReviewStatus,
            action: ViewerReviewAction.ReviewRequested,
        },
    };
}

describe(runManualReviewCli.name, () => {
    it('prints help', () => {
        const repo = createTestRepo();
        try {
            const result = runCli({
                args: ['--help'],
                cwd: repo.dir,
            });

            assert.deepEquals(
                {
                    exitCode: result.exitCode,
                    hasCommands: result.output.includes('request-changes [summary]'),
                },
                {
                    exitCode: 0,
                    hasCommands: true,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('exits with the invalid verdict code before loading anything', () => {
        const repo = createTestRepo();
        try {
            assert.strictEquals(
                runCli({
                    args: [
                        'next',
                        'lgtm',
                    ],
                    cwd: repo.dir,
                }).exitCode,
                manualReviewExitCodes[ManualReviewErrorReason.InvalidVerdict],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('exits 2 without a command when there is no terminal to prompt in', () => {
        const repo = createTestRepo();
        try {
            assert.strictEquals(
                runCli({
                    args: [],
                    cwd: repo.dir,
                }).exitCode,
                2,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('exits 2 with only the message for an unknown flag', () => {
        const repo = createTestRepo();
        try {
            const result = runCli({
                args: [
                    'state',
                    '--nope',
                ],
                cwd: repo.dir,
            });

            assert.deepEquals(
                {
                    exitCode: result.exitCode,
                    hasStack: result.output.includes('    at '),
                },
                {
                    exitCode: 2,
                    hasStack: false,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('starts a review in its own copy and posts it from there, without asking when given -y', async () => {
        const {review, run, copyPath} = createCliReview();
        try {
            await run([
                'start',
                review.pullRequest.url,
                '-y',
            ]);
            const copyGit = new RepoGit(copyPath);
            copyGit.writeFile({
                path: 'src/thing.ts',
                contents: '// pr: rename this\nconst thing = 2;\n',
            });
            await run(
                [
                    'approve',
                    '-y',
                ],
                {
                    repoDir: copyPath,
                },
            );

            assert.deepEquals(
                {
                    comments: getObjectTypedValues(review.forge.reviewComments)
                        .flat()
                        .map((comment) => comment.body),
                    thing: copyGit.readFile('src/thing.ts'),
                    workBranch: review.work.git.currentBranch(),
                    copyBranch: copyGit.currentBranch(),
                    headSubject: copyGit
                        .run([
                            'log',
                            '-1',
                            '--format=%s',
                        ])
                        .trim(),
                },
                {
                    comments: ['rename this'],
                    thing: 'const thing = 2;\n',
                    workBranch: 'review',
                    copyBranch: 'review__feature',
                    headSubject: 'review',
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('writes a starter config once', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/thing.ts': 'const thing = 1;\n',
            });
            const first = runCli({
                args: ['init'],
                cwd: join(repo.dir, 'src'),
            });
            const second = runCli({
                args: ['init'],
                cwd: repo.dir,
            });

            assert.deepEquals(
                {
                    firstExitCode: first.exitCode,
                    hasConfig: repo.git.fileExists('configs/manual-review.config.ts'),
                    secondExitCode: second.exitCode,
                },
                {
                    firstExitCode: 0,
                    hasConfig: true,
                    secondExitCode: 2,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('shows where the checked-out review stands', async () => {
        const {review, run} = createCliReview();
        try {
            await run(['state']);
            checkOutReviewBranch(review);
            await run([
                'start',
                '7',
                '-y',
            ]);
            await run(['state']);

            assert.strictEquals(review.work.git.currentBranch(), 'review__feature');
        } finally {
            review.cleanup();
        }
    });

    it('resets and aborts a review', async () => {
        const {review, run} = createCliReview();
        try {
            checkOutReviewBranch(review);
            await run([
                'start',
                '7',
                '-y',
            ]);
            await run([
                'reset',
                '-y',
            ]);
            const branchAfterReset = review.work.git.currentBranch();
            await run([
                'abort',
                '-y',
            ]);

            assert.deepEquals(
                {
                    branchAfterReset,
                    branchAfterAbort: review.work.git.currentBranch(),
                },
                {
                    branchAfterReset: 'review__feature',
                    branchAfterAbort: 'feature',
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('aborts to a detached HEAD when the head branch is checked out elsewhere', async () => {
        const {review, run} = createCliReview();
        const otherWorktree = mkdtempSync(join(tmpdir(), 'manual-review-other-'));
        try {
            checkOutReviewBranch(review);
            await run([
                'start',
                '7',
                '-y',
            ]);
            review.work.git.run([
                'worktree',
                'add',
                '--quiet',
                otherWorktree,
                'feature',
            ]);
            await run([
                'abort',
                '-y',
            ]);

            assert.isUndefined(review.work.git.currentBranch());
        } finally {
            review.cleanup();
            rmSync(otherWorktree, {
                recursive: true,
                force: true,
            });
        }
    });

    it('refuses to reset or abort when no review is checked out', async () => {
        const {review, run} = createCliReview();
        try {
            await Promise.all(
                [
                    'reset',
                    'abort',
                ].map(async (command) => {
                    await assert.throws(
                        run([
                            command,
                            '-y',
                        ]),
                        {
                            matchConstructor: ManualReviewError,
                            matchMessage: 'No review is checked out here',
                        },
                    );
                }),
            );
        } finally {
            review.cleanup();
        }
    });

    it('posts with each verdict command', async () => {
        const {review, run} = createCliReview();
        try {
            checkOutReviewBranch(review);
            await run([
                'start',
                '7',
                '-y',
            ]);
            review.work.write({
                'src/thing.ts': '// pr: first\nconst thing = 2;\n',
            });
            await run([
                'request-changes',
                'needs',
                'work',
                '-y',
            ]);
            review.work.write({
                'src/thing.ts': '// pr: second\nconst thing = 2;\n',
            });
            await run([
                'comment',
                '-y',
            ]);

            assert.deepEquals(
                getObjectTypedValues(review.forge.reviewComments)
                    .flat()
                    .map((comment) => comment.body),
                [
                    'first',
                    'second',
                ],
            );
        } finally {
            review.cleanup();
        }
    });

    it('rejects extra arguments and refuses to ask without a terminal', async () => {
        const {review, run} = createCliReview();
        try {
            const messages = await Promise.all(
                [
                    [
                        'start',
                        '7',
                        '8',
                    ],
                    [
                        'here',
                        'now',
                    ],
                    [
                        'state',
                        'now',
                    ],
                    [
                        'reset',
                        'now',
                    ],
                    [
                        'abort',
                        'now',
                    ],
                    [
                        'init',
                        'now',
                    ],
                    ['start'],
                ].map(async (args) => {
                    const error = await run(args).catch((caught: unknown) => caught);
                    return error instanceof Error ? error.message : undefined;
                }),
            );

            assert.deepEquals(
                messages.map((message) => message?.split('\n')[0]),
                [
                    'Too many arguments for start: 7 8',
                    'Too many arguments for here: now',
                    'Too many arguments for state: now',
                    'Too many arguments for reset: now',
                    'Too many arguments for abort: now',
                    'Too many arguments for init: now',
                    'No pull request is waiting on your review.',
                ],
            );
        } finally {
            review.cleanup();
        }
    });

    it("won't post without -y when there is no terminal to ask in", async () => {
        const {review, run} = createCliReview();
        try {
            checkOutReviewBranch(review);
            await run([
                'start',
                '7',
                '-y',
            ]);

            await assert.throws(run(['approve']), {
                matchMessage: "There's no terminal to ask in, so pass -y to go ahead.",
            });
        } finally {
            review.cleanup();
        }
    });

    it('starts the review when the earlier reviews lookup fails', async () => {
        const {review, run, copyPath} = createCliReview();
        review.forge.listReviews = () => Promise.reject(new Error('forge is down'));
        try {
            await run([
                'start',
                '7',
            ]);

            assert.strictEquals(new RepoGit(copyPath).currentBranch(), 'review__feature');
        } finally {
            review.cleanup();
        }
    });

    it('uses the init config named with --init-config from the review copy', async () => {
        const {review, run} = createCliReview({
            headFiles: {
                'src/thing.ts': 'const thing = 2;\n',
                'configs/review-setup.json': '{"setupCommand": "echo from-pr && exit 1"}\n',
            },
        });
        try {
            await assert.throws(
                run([
                    'start',
                    review.pullRequest.url,
                    '--init-config',
                    'configs/review-setup.json',
                ]),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage:
                        "Setup command 'echo from-pr && exit 1' failed:\nfrom-pr\nExit code 1.",
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('uses the rules config named with --rules-config from the review copy', async () => {
        const {review, run} = createCliReview({
            headFiles: {
                'src/thing.ts': 'const thing = 2;\n',
                'tools/review.json': '{"fromPullRequest": true}\n',
            },
        });
        try {
            await assert.throws(
                run(
                    [
                        'start',
                        '7',
                        '--rules-config',
                        'tools/review.json',
                    ],
                    {
                        rulesConfig: undefined,
                    },
                ),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'fromPullRequest',
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('posts the review and starts the next one in its own copy with next', async () => {
        const {review, run, copyPath} = createCliReview();
        try {
            review.work.git.run([
                'push',
                '--quiet',
                'origin',
                'origin/feature:refs/heads/other',
            ]);
            review.forge.searchResults.push({
                ...createReviewRequest(review),
                number: 8,
                url: review.forge.links.pullRequest(8),
                headBranch: 'other',
            });
            await run([
                'start',
                '7',
                '-y',
            ]);
            new RepoGit(copyPath).writeFile({
                path: 'src/thing.ts',
                contents: '// pr: rename this\nconst thing = 2;\n',
            });
            await run(
                [
                    'next',
                    'approve',
                    '-y',
                ],
                {
                    repoDir: copyPath,
                },
            );

            assert.deepEquals(
                {
                    comments: getObjectTypedValues(review.forge.reviewComments)
                        .flat()
                        .map((comment) => comment.body),
                    nextCopyBranch: new RepoGit(join(copyPath, '..', '8')).currentBranch(),
                },
                {
                    comments: ['rename this'],
                    nextCopyBranch: 'review__other',
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('starts the next pull request waiting on the reviewer when start gets no pull request', async () => {
        const {review, run, copyPath} = createCliReview();
        try {
            review.forge.searchResults.push(createReviewRequest(review));
            await run([
                'start',
                '-y',
            ]);

            assert.strictEquals(new RepoGit(copyPath).currentBranch(), 'review__feature');
        } finally {
            review.cleanup();
        }
    });

    it('starts a review in a copy with here, and abort removes it', async () => {
        const {review, run, copyPath} = createCliReview();
        try {
            review.work.git.run([
                'checkout',
                '--quiet',
                'feature',
            ]);
            await run([
                'here',
                '-y',
            ]);
            const hadCopy = existsSync(copyPath);
            await run(
                [
                    'abort',
                    '-y',
                ],
                {
                    repoDir: copyPath,
                },
            );

            assert.deepEquals(
                {
                    hadCopy,
                    hasCopy: existsSync(copyPath),
                },
                {
                    hadCopy: true,
                    hasCopy: false,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('puts the review copy in the folder given with --copies-dir, resolved against the repo', async () => {
        const {review, run} = createCliReview();
        const copiesDir = mkdtempSync(join(tmpdir(), 'manual-review-cli-copies-'));
        try {
            await run([
                'start',
                '7',
                '-y',
                '--copies-dir',
                relative(review.work.dir, copiesDir),
            ]);

            assert.deepEquals(
                [
                    copiesDir,
                    review.session.userConfig.reviewCopiesDir,
                ].map((parent) => {
                    return existsSync(
                        join(parent, review.forge.repo.owner, review.forge.repo.name, '7'),
                    );
                }),
                [
                    true,
                    false,
                ],
            );
        } finally {
            review.cleanup();
            rmSync(copiesDir, {
                recursive: true,
                force: true,
            });
        }
    });

    it('writes a starter config to the path given with --rules-config', async () => {
        const repo = createTestRepo();
        try {
            await runManualReviewCli({
                rawArgs: [
                    'init',
                    '--rules-config',
                    'review.config.ts',
                ],
                importMeta: {
                    filename: cliScriptPath,
                },
                options: {
                    repoDir: repo.dir,
                },
            });

            assert.isTrue(repo.git.fileExists('review.config.ts'));
        } finally {
            repo.cleanup();
        }
    });

    it("writes a starter config to the init config's rulesConfigPath", async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'manual-review-init.config.json': '{"rulesConfigPath": "tools/review.ts"}\n',
            });
            await runManualReviewCli({
                rawArgs: ['init'],
                importMeta: {
                    filename: cliScriptPath,
                },
                options: {
                    repoDir: repo.dir,
                },
            });

            assert.isTrue(repo.git.fileExists('tools/review.ts'));
        } finally {
            repo.cleanup();
        }
    });

    it('exits 1 with the message when the forge login fails', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'manual-review.config.json': '{"forge": "github"}',
            });
            repo.git.run([
                'remote',
                'add',
                'origin',
                'ssh://unknown.example.test/owner/repo.git',
            ]);

            assert.strictEquals(
                runCli({
                    args: ['state'],
                    cwd: repo.dir,
                }).exitCode,
                1,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('exits 1 for a failure it has no special handling for', () => {
        const directory = mkdtempSync(join(tmpdir(), 'manual-review-no-repo-'));
        try {
            assert.strictEquals(
                runCli({
                    args: ['state'],
                    cwd: directory,
                }).exitCode,
                1,
            );
        } finally {
            rmSync(directory, {
                recursive: true,
                force: true,
            });
        }
    });
});
