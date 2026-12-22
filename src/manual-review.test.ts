import {assert, assertWrap} from '@augment-vir/assert';
import {getObjectTypedValues, type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ReviewVerdict} from 'forge-adapter';
import {existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ManualReviewError, ManualReviewErrorReason} from './errors/manual-review.error.js';
import {RepoGit} from './git/repo-git.js';
import {withGitConfig} from './git/test-repo.mock.js';
import {ManualReview} from './manual-review.js';
import {
    checkOutReviewBranch,
    createReviewSession,
    pointOriginAtForge,
} from './review-actions/review-session.mock.js';
import {type StartReviewResult} from './review-actions/start-review.js';
import {getCommonGitDir, removeReviewCopy} from './review-copies/review-copies.js';
import {type ReviewState, ReviewStatus} from './review-state/review-state.js';
import {type ManualReviewOptions} from './session/load-session.js';

const translationsConfigPath = 'configs/manual-review.config.ts';
/** A rules config whose one rule commits away every change under `translations/`. */
const translationsConfig = [
    'export default {',
    '    ruleSets: [',
    '        {',
    "            name: 'fixture',",
    '            rules: [',
    '                {',
    "                    name: 'fixture/translations',",
    "                    phase: 'whole-files',",
    "                    commitMessage: 'translations',",
    '                    run({git}) {',
    "                        git.run(['add', '--', 'translations']);",
    '                    },',
    '                },',
    '            ],',
    '        },',
    '    ],',
    '};',
    '',
].join('\n');

function createManualReview(sessionParams: Parameters<typeof createReviewSession>[0] = {}) {
    const review = createReviewSession(sessionParams);
    const sshConfig = pointOriginAtForge(review);
    const options = {
        forge: review.forge,
        onReviewStateChange(state: Readonly<ReviewState>) {
            review.reportedStates.push(state);
        },
        userConfig: {
            reviewCopiesDir: review.session.userConfig.reviewCopiesDir,
        },
    };
    return {
        review,
        options,
        sshConfig,
        manualReview: new ManualReview({
            ...options,
            repoDir: review.work.dir,
        }),
    };
}

const installedPackageJson = '{"type": "module", "exports": "./index.js"}\n';
const installCommand =
    'mkdir -p node_modules && cp -R packages/translations-config node_modules/translations-config';
/** A rules config that only loads once the init config's `setupCommand` has installed its import. */
const installedConfigFiles = {
    '.gitignore': 'node_modules/\n',
    'packages/translations-config/package.json': installedPackageJson,
    'packages/translations-config/index.js': translationsConfig,
    'configs/manual-review-init.config.json': JSON.stringify({
        setupCommand: installCommand,
    }),
    [translationsConfigPath]: "export {default} from 'translations-config';\n",
};

/** What {@link summarizeStart} gives when {@link translationsConfig} was used. */
const translationsSummary = {
    committedBy: [
        'fixture/translations',
    ],
    leftForReview: [
        'src/thing.ts',
    ],
};

/** Lets a TypeScript rules config with `export default` load. */
const modulePackageJson = {
    'package.json': '{"type": "module"}\n',
};

/**
 * A review whose pull request changes `src/thing.ts` and `translations/en.json`, with `configFiles`
 * committed on both branches.
 */
function createTranslationsReview(
    configFiles: Readonly<Record<string, string>> = {
        [translationsConfigPath]: translationsConfig,
    },
) {
    const config = {
        ...modulePackageJson,
        ...configFiles,
    };
    return createManualReview({
        baseFiles: {
            ...config,
            'src/thing.ts': 'const thing = 1;\n',
            'translations/en.json': '{"hello": "Hello"}\n',
        },
        headFiles: {
            ...config,
            'src/thing.ts': 'const thing = 2;\n',
            'translations/en.json': '{"hello": "Hi"}\n',
        },
    });
}

/** Starts pull request #7 by its URL from a fresh folder outside the repo, so the repo is cloned. */
async function startFromOutside({
    review,
    options,
    sshConfig,
    extraOptions = {},
    isFresh,
}: Readonly<
    SelectFrom<
        ReturnType<typeof createManualReview>,
        {
            review: true;
            options: true;
            sshConfig: true;
        }
    > & {
        extraOptions?: Readonly<ManualReviewOptions> | undefined;
        isFresh?: boolean | undefined;
    }
>) {
    const outsideDir = mkdtempSync(join(tmpdir(), 'manual-review-outside-'));
    try {
        return await withGitConfig(sshConfig, async () => {
            return await new ManualReview({
                ...options,
                ...extraOptions,
                repoDir: outsideDir,
            }).start({
                pr: review.pullRequest.url,
                isFresh,
            });
        });
    } finally {
        rmSync(outsideDir, {
            recursive: true,
            force: true,
        });
    }
}

/** Which rules committed something and which files are left for review. */
function summarizeStart(started: Readonly<Awaited<ReturnType<ManualReview['start']>>>) {
    return {
        committedBy: started.ruleCommits.map((commits) => commits.ruleName),
        leftForReview: new RepoGit(assertWrap.isDefined(started.copyPath))
            .run([
                'diff',
                '--name-only',
                'HEAD',
            ])
            .trim()
            .split('\n'),
    };
}

describe(ManualReview.name, () => {
    it('reviews a pull request from start to posted review', async () => {
        const {review, options, manualReview} = createManualReview();
        try {
            const stateBefore = await manualReview.getState();
            const started = await manualReview.start({
                pr: review.pullRequest.url,
            });
            assert.isDefined(started.copyPath);
            new RepoGit(started.copyPath).writeFile({
                path: 'src/thing.ts',
                contents: '// pr: rename this\nconst thing = 2;\n',
            });
            const copyManualReview = new ManualReview({
                ...options,
                repoDir: started.copyPath,
            });
            const stateDuring = await copyManualReview.getState();
            const submission = await copyManualReview.previewSubmission({
                verdict: ReviewVerdict.Comment,
            });
            await copyManualReview.submit({
                verdict: ReviewVerdict.Comment,
                previewed: submission,
            });

            assert.deepEquals(
                {
                    stateBefore,
                    unposted: stateDuring?.unpostedMarkers,
                    previewed: submission.comments.map((comment) => comment.body),
                    posted: getObjectTypedValues(review.forge.reviewComments)
                        .flat()
                        .map((comment) => comment.body),
                },
                {
                    stateBefore: undefined,
                    unposted: [
                        {
                            path: 'src/thing.ts',
                            line: 1,
                        },
                    ],
                    previewed: ['rename this'],
                    posted: ['rename this'],
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it("clones the repo to review a pull request from a folder outside it, using the pull request's config", async () => {
        const {review, options, sshConfig} = createTranslationsReview();
        try {
            const started = await startFromOutside({
                review,
                options,
                sshConfig,
            });
            assert.isDefined(started.copyPath);

            assert.deepEquals(
                {
                    copyBranch: new RepoGit(started.copyPath).currentBranch(),
                    copyOf: getCommonGitDir(new RepoGit(started.copyPath)),
                    workBranch: review.work.git.currentBranch(),
                    ...summarizeStart(started),
                },
                {
                    copyBranch: 'review__feature',
                    copyOf: realpathSync(
                        join(
                            options.userConfig.reviewCopiesDir,
                            review.forge.repo.owner,
                            review.forge.repo.name,
                            'clone',
                            '.git',
                        ),
                    ),
                    workBranch: 'review',
                    ...translationsSummary,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it("reads the config from a review copy that's already there", async () => {
        const {review, options, sshConfig} = createTranslationsReview();
        try {
            const first = await startFromOutside({
                review,
                options,
                sshConfig,
            });
            const again = await startFromOutside({
                review,
                options,
                sshConfig,
                isFresh: true,
            });

            assert.deepEquals(
                {
                    copyPath: again.copyPath,
                    ...summarizeStart(again),
                },
                {
                    copyPath: first.copyPath,
                    ...translationsSummary,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it("uses a given rules config over the pull request's", async () => {
        const {review, options, sshConfig} = createTranslationsReview();
        try {
            const started = await startFromOutside({
                review,
                options,
                sshConfig,
                extraOptions: {
                    rulesConfig: {},
                },
            });

            assert.deepEquals(summarizeStart(started), {
                committedBy: [],
                leftForReview: [
                    'src/thing.ts',
                    'translations/en.json',
                ],
            });
        } finally {
            review.cleanup();
        }
    });

    it('runs the init config setup command before loading a rules config that needs it', async () => {
        const {review, options, sshConfig, manualReview} =
            createTranslationsReview(installedConfigFiles);
        try {
            const fromOutside = await startFromOutside({
                review,
                options,
                sshConfig,
            });
            const outsideSummary = summarizeStart(fromOutside);
            /** The reviewer's own checkout has its dependencies installed. */
            review.work.git.writeFile({
                path: 'node_modules/translations-config/package.json',
                contents: installedPackageJson,
            });
            review.work.git.writeFile({
                path: 'node_modules/translations-config/index.js',
                contents: translationsConfig,
            });
            removeReviewCopy({
                git: new RepoGit(
                    getCommonGitDir(new RepoGit(assertWrap.isDefined(fromOutside.copyPath))),
                ),
                copy: {
                    path: assertWrap.isDefined(fromOutside.copyPath),
                    branch: fromOutside.reviewBranch,
                },
            });
            const fromCheckout = await manualReview.start({
                pr: 7,
            });

            assert.deepEquals(
                [
                    outsideSummary,
                    summarizeStart(fromCheckout),
                ],
                [
                    translationsSummary,
                    translationsSummary,
                ],
            );
        } finally {
            review.cleanup();
        }
    });

    it("loads the init config's rules config, unless the options give another", async () => {
        const {review, options, sshConfig} = createTranslationsReview({
            'tools/review-setup.json': '{"rulesConfigPath": "review.ts"}\n',
            'tools/review.ts': translationsConfig,
            'tools/empty.ts': 'export default {};\n',
        });
        try {
            const fromInitConfig = summarizeStart(
                await startFromOutside({
                    review,
                    options,
                    sshConfig,
                    extraOptions: {
                        initConfigPath: 'tools/review-setup.json',
                    },
                }),
            );
            const overridden = summarizeStart(
                await startFromOutside({
                    review,
                    options,
                    sshConfig,
                    extraOptions: {
                        initConfigPath: 'tools/review-setup.json',
                        rulesConfigPath: 'tools/empty.ts',
                    },
                    isFresh: true,
                }),
            );

            assert.deepEquals(
                {
                    fromInitConfig,
                    overridden,
                },
                {
                    fromInitConfig: translationsSummary,
                    overridden: {
                        committedBy: [],
                        leftForReview: [
                            'src/thing.ts',
                            'translations/en.json',
                        ],
                    },
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('fails to start when the setup command fails, and can start again after', async () => {
        const {review, options, sshConfig} = createTranslationsReview({
            ...installedConfigFiles,
            'configs/manual-review-init.config.json': JSON.stringify({
                setupCommand: `test -e "$SETUP_READY_FILE" && ${installCommand}`,
            }),
        });
        const readyFile = join(options.userConfig.reviewCopiesDir, 'ready');
        process.env.SETUP_READY_FILE = readyFile;
        try {
            await assert.throws(
                startFromOutside({
                    review,
                    options,
                    sshConfig,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'failed:\nExit code 1.',
                },
            );
            const lastStatus = review.reportedStates.at(-1)?.status;
            writeFileSync(readyFile, '');

            assert.deepEquals(
                {
                    lastStatus,
                    again: summarizeStart(
                        await startFromOutside({
                            review,
                            options,
                            sshConfig,
                        }),
                    ),
                },
                {
                    lastStatus: ReviewStatus.StartFailed,
                    again: translationsSummary,
                },
            );
        } finally {
            delete process.env.SETUP_READY_FILE;
            review.cleanup();
        }
    });

    it('runs the rules of a config that changed since the review started', async () => {
        const importedConfigPath = 'configs/my-rules.js';
        async function runAfterPush(
            continueReview: (
                manualReview: ManualReview,
            ) => Promise<SelectFrom<StartReviewResult, {ruleCommits: true}>>,
        ) {
            const {review, options} = createTranslationsReview({
                'configs/package.json': '{"type": "module"}\n',
                [translationsConfigPath]: "export {default} from './my-rules.js';\n",
                [importedConfigPath]: translationsConfig,
            });
            try {
                /** Given as an object so nothing is imported yet, as in a new CLI process. */
                const {copyPath} = await new ManualReview({
                    ...options,
                    repoDir: review.work.dir,
                    rulesConfig: {},
                }).start({
                    pr: 7,
                });
                review.pullRequest.headSha = review.pushToHead({
                    [importedConfigPath]: translationsConfig.replace(
                        'fixture/translations',
                        'fixture/pushed',
                    ),
                });
                const continued = await continueReview(
                    new ManualReview({
                        ...options,
                        repoDir: copyPath,
                    }),
                );
                return continued.ruleCommits.map((commits) => commits.ruleName);
            } finally {
                review.cleanup();
            }
        }

        assert.deepEquals(
            {
                started: await runAfterPush(async (manualReview) => {
                    return await manualReview.start({
                        pr: 7,
                    });
                }),
                /** The CLI shows the state before it resets. */
                reset: await runAfterPush(async (manualReview) => {
                    await manualReview.getState();
                    return await manualReview.reset();
                }),
            },
            {
                started: ['fixture/pushed'],
                reset: ['fixture/pushed'],
            },
        );
    });

    it("keeps unposted comments that only the review copy's config recognizes", async () => {
        const {review, options, sshConfig} = createTranslationsReview({
            'manual-review.config.json': '{"markerTriggers": ["nit"]}\n',
        });
        try {
            const started = await startFromOutside({
                review,
                options,
                sshConfig,
            });
            new RepoGit(assertWrap.isDefined(started.copyPath)).writeFile({
                path: 'src/thing.ts',
                contents: '// nit: rename this\nconst thing = 2;\n',
            });

            const error = await startFromOutside({
                review,
                options,
                sshConfig,
            }).catch((error: unknown) => error);

            assert.instanceOf(error, ManualReviewError);
            assert.strictEquals(error.reason, ManualReviewErrorReason.UnpostedMarkers);
        } finally {
            review.cleanup();
        }
    });

    it("fails to start when the pull request's config can't be loaded", async () => {
        const {review, options, sshConfig} = createManualReview({
            headFiles: {
                ...modulePackageJson,
                [translationsConfigPath]: "import 'not-installed-package';\nexport default {};\n",
                'src/thing.ts': 'const thing = 2;\n',
            },
        });
        try {
            await assert.throws(
                startFromOutside({
                    review,
                    options,
                    sshConfig,
                }),
                {
                    matchMessage:
                        "Failed to load the rules config: Cannot find package 'not-installed-package'",
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('works on a review whose setup command failed', async () => {
        const {review, options, manualReview} = createTranslationsReview({
            ...installedConfigFiles,
            'configs/manual-review-init.config.json': '{"setupCommand": "exit 1"}\n',
        });
        const copyPath = join(
            options.userConfig.reviewCopiesDir,
            review.forge.repo.owner,
            review.forge.repo.name,
            '7',
        );
        const copyManualReview = new ManualReview({
            ...options,
            repoDir: copyPath,
        });
        const setupError = {
            matchMessage: "Setup command 'exit 1' failed",
        };
        try {
            await assert.throws(
                manualReview.start({
                    pr: 7,
                }),
                setupError,
            );
            await assert.throws(
                copyManualReview.start({
                    pr: 7,
                }),
                setupError,
            );
            await assert.throws(copyManualReview.reset(), setupError);
            const state = await copyManualReview.getState();
            new RepoGit(copyPath).writeFile({
                path: 'src/thing.ts',
                contents: '// nit: rename this\nconst thing = 2;\n',
            });
            await assert.throws(
                copyManualReview.start({
                    pr: 7,
                }),
                {
                    matchMessage: "can't be checked for unposted review comments",
                },
            );
            const aborted = await copyManualReview.abort();

            assert.deepEquals(
                {
                    unknownInState: state?.areMarkerTriggersUnknown,
                    unknownInAborted: aborted.areMarkerTriggersUnknown,
                    isCopyLeft: existsSync(copyPath),
                },
                {
                    unknownInState: true,
                    unknownInAborted: true,
                    isCopyLeft: false,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it("uses the review's own config from the repo's checkout", async () => {
        const {review, manualReview} = createManualReview({
            headFiles: {
                'src/thing.ts': 'const thing = 2;\n',
                'manual-review.config.json': '{"markerTriggers": ["nit"]}\n',
            },
        });
        try {
            review.work.git.run([
                'checkout',
                '--quiet',
                '-b',
                'feature',
                review.baseSha,
            ]);
            const started = await manualReview.start({
                pr: 7,
            });
            new RepoGit(assertWrap.isDefined(started.copyPath)).writeFile({
                path: 'src/thing.ts',
                contents: '// nit: rename this\nconst thing = 2;\n',
            });
            const state = await manualReview.getState();
            const submission = await manualReview.previewSubmission({
                verdict: ReviewVerdict.Comment,
            });
            const aborted = await manualReview.abort();
            const markers = [
                {
                    path: 'src/thing.ts',
                    line: 1,
                },
            ];

            assert.deepEquals(
                {
                    unposted: state?.unpostedMarkers,
                    previewed: submission.comments.map((comment) => comment.body),
                    discarded: aborted.unpostedMarkers,
                },
                {
                    unposted: markers,
                    previewed: ['rename this'],
                    discarded: markers,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('keeps a changed config at another path up for review, whatever its own rules commit', async () => {
        const {review, options} = createManualReview({
            baseFiles: {
                ...modulePackageJson,
                'src/thing.ts': 'const thing = 1;\n',
            },
            headFiles: {
                'src/thing.ts': 'const thing = 2;\n',
                'tools/review-setup.json': '{"rulesConfigPath": "review.ts"}\n',
                'tools/review.ts': translationsConfig.replace("'--', 'translations'", "'--', '.'"),
            },
        });
        try {
            const started = await new ManualReview({
                ...options,
                repoDir: review.work.dir,
                initConfigPath: 'tools/review-setup.json',
            }).start({
                pr: 7,
            });

            assert.deepEquals(summarizeStart(started), {
                committedBy: [
                    'fixture/translations',
                    'core/configs',
                    'core/new-files-empty',
                ],
                leftForReview: [
                    'tools/review-setup.json',
                    'tools/review.ts',
                ],
            });
        } finally {
            review.cleanup();
        }
    });

    it('fails to start, before any rule commits, when the setup command changes a tracked file', async () => {
        const {review, options, manualReview} = createTranslationsReview({
            [translationsConfigPath]: translationsConfig,
            'configs/manual-review-init.config.json': JSON.stringify({
                setupCommand: 'echo changed >> translations/en.json',
            }),
        });
        try {
            await assert.throws(
                manualReview.start({
                    pr: 7,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'no longer matches',
                },
            );

            assert.isEmpty(
                new RepoGit(
                    join(
                        options.userConfig.reviewCopiesDir,
                        review.forge.repo.owner,
                        review.forge.repo.name,
                        '7',
                    ),
                )
                    .run([
                        'log',
                        '--format=%s',
                        `${review.baseSha}..HEAD`,
                    ])
                    .trim(),
            );
        } finally {
            review.cleanup();
        }
    });

    it('resets and aborts the checked-out review', async () => {
        const {review, manualReview} = createManualReview();
        try {
            checkOutReviewBranch(review);
            await manualReview.start({
                pr: 7,
            });
            const reset = await manualReview.reset();
            const abort = await manualReview.abort();

            assert.deepEquals(
                {
                    discardedCommits: reset.discarded.commits.length,
                    resetBranch: reset.reviewBranch,
                    checkedOutBranch: abort.checkedOutBranch,
                    stateAfter: await manualReview.getState(),
                },
                {
                    discardedCommits: 0,
                    resetBranch: 'review__feature',
                    checkedOutBranch: 'feature',
                    stateAfter: undefined,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('starts a review of the checked-out branch in its own copy', async () => {
        const {review, manualReview} = createManualReview();
        try {
            review.work.git.run([
                'checkout',
                '--quiet',
                'feature',
            ]);
            const result = await manualReview.startHere();

            assert.deepEquals(
                {
                    pullRequestNumber: result.pullRequest.number,
                    hasCopy: !!result.copyPath,
                },
                {
                    pullRequestNumber: 7,
                    hasCopy: true,
                },
            );
        } finally {
            review.cleanup();
        }
    });
});
