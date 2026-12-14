import {assert} from '@augment-vir/assert';
import {getObjectTypedValues} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ReviewVerdict} from 'forge-adapter';
import {mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RepoGit} from './git/repo-git.js';
import {withGitConfig} from './git/test-repo.mock.js';
import {ManualReview} from './manual-review.js';
import {
    checkOutReviewBranch,
    createReviewSession,
    pointOriginAtForge,
} from './review-actions/review-session.mock.js';
import {getCommonGitDir} from './review-copies/review-copies.js';

function createManualReview() {
    const review = createReviewSession();
    const sshConfig = pointOriginAtForge(review);
    const options = {
        forge: review.forge,
        repoConfig: {},
        userConfig: {
            reviewCopiesDir: review.session.config.user.reviewCopiesDir,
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

    it('clones the repo to review a pull request from a folder outside it', async () => {
        const {review, options, sshConfig} = createManualReview();
        const outsideDir = mkdtempSync(join(tmpdir(), 'manual-review-outside-'));
        try {
            const started = await withGitConfig(sshConfig, async () => {
                return await new ManualReview({
                    ...options,
                    repoDir: outsideDir,
                }).start({
                    pr: review.pullRequest.url,
                });
            });
            assert.isDefined(started.copyPath);

            assert.deepEquals(
                {
                    copyBranch: new RepoGit(started.copyPath).currentBranch(),
                    copyOf: getCommonGitDir(new RepoGit(started.copyPath)),
                    workBranch: review.work.git.currentBranch(),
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
                },
            );
        } finally {
            review.cleanup();
            rmSync(outsideDir, {
                recursive: true,
                force: true,
            });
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
