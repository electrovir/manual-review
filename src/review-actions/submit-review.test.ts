// cspell:words gpgsign
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ReviewState as ForgeReviewState, ReviewVerdict} from 'forge-adapter';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {removeReviewNote, ReviewNote} from '../review-branch/review-notes.js';
import {FakeForgeWrite} from '../review-posting/fake-forge.mock.js';
import {ReviewStatus} from '../review-state/review-state.js';
import {checkOutReviewBranch, createReviewSession} from './review-session.mock.js';
import {startReview} from './start-review.js';
import {previewReviewSubmission, submitReview} from './submit-review.js';

async function startThingReview() {
    const review = createReviewSession();
    checkOutReviewBranch(review);
    await startReview({
        session: review.session,
        pr: 7,
    });
    review.work.write({
        'src/thing.ts': '// pr: rename this\nconst thing = 2;\n',
    });
    return review;
}

describe(previewReviewSubmission.name, () => {
    it('changes nothing', async () => {
        const review = await startThingReview();
        try {
            const submission = await previewReviewSubmission({
                session: review.session,
                verdict: ReviewVerdict.Comment,
            });

            assert.deepEquals(
                {
                    comments: submission.comments.map((comment) => comment.body),
                    thing: review.work.read('src/thing.ts'),
                    writes: review.forge.writes,
                },
                {
                    comments: ['rename this'],
                    thing: '// pr: rename this\nconst thing = 2;\n',
                    writes: [],
                },
            );
        } finally {
            review.cleanup();
        }
    });
});

describe(submitReview.name, () => {
    it('posts the comments, removes them, and commits what was read', async () => {
        const review = await startThingReview();
        try {
            const result = await submitReview({
                session: review.session,
                verdict: ReviewVerdict.RequestChanges,
                body: 'A few things.',
            });

            assert.deepEquals(
                {
                    reviewStates: review.forge.reviews.map((forgeReview) => forgeReview.state),
                    thing: review.work.read('src/thing.ts'),
                    headSubject: review.work.git
                        .run([
                            'log',
                            '-1',
                            '--format=%s',
                        ])
                        .trim(),
                    isClean: !review.work.git.run([
                        'status',
                        '--porcelain',
                    ]),
                    lastStatuses: review.reportedStates.slice(-2).map((state) => {
                        return [
                            state.status,
                            state.isPending,
                        ];
                    }),
                    stateReportErrors: result.stateReportErrors,
                },
                {
                    reviewStates: [ForgeReviewState.ChangesRequested],
                    thing: 'const thing = 2;\n',
                    headSubject: 'review',
                    isClean: true,
                    lastStatuses: [
                        [
                            ReviewStatus.RequestedChanges,
                            true,
                        ],
                        [
                            ReviewStatus.RequestedChanges,
                            false,
                        ],
                    ],
                    stateReportErrors: [],
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('posts nothing when the review changed after the preview', async () => {
        const review = await startThingReview();
        try {
            const previewed = await previewReviewSubmission({
                session: review.session,
                verdict: ReviewVerdict.Comment,
            });
            review.work.write({
                'src/thing.ts': '// pr: rename this\n// pr: and this\nconst thing = 2;\n',
            });
            await assert.throws(
                submitReview({
                    session: review.session,
                    verdict: ReviewVerdict.Comment,
                    previewed,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'The review changed after it was previewed',
                },
            );

            assert.deepEquals(review.forge.writes, []);
        } finally {
            review.cleanup();
        }
    });

    it('keeps the comments in the code when posting fails', async () => {
        const review = await startThingReview();
        try {
            review.forge.writeFailures[FakeForgeWrite.CreateReview] = {
                landed: false,
            };
            await assert.throws(
                submitReview({
                    session: review.session,
                    verdict: ReviewVerdict.Comment,
                }),
            );

            assert.deepEquals(
                {
                    thing: review.work.read('src/thing.ts'),
                    lastStatus: review.reportedStates.at(-1)?.status,
                },
                {
                    thing: '// pr: rename this\nconst thing = 2;\n',
                    lastStatus: ReviewStatus.PostFailed,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('refuses to post a review branch that has no recorded pull request head', async () => {
        const review = await startThingReview();
        try {
            await removeReviewNote({
                git: review.work.git,
                note: ReviewNote.ReviewedHead,
                headBranch: 'feature',
            });
            const error = await previewReviewSubmission({
                session: review.session,
                verdict: ReviewVerdict.Comment,
            }).catch((caught: unknown) => caught);

            assert.instanceOf(error, ManualReviewError);
            assert.strictEquals(error.reason, ManualReviewErrorReason.NotReviewBranch);
        } finally {
            review.cleanup();
        }
    });

    it('says the review was posted when committing what was read fails', async () => {
        const review = await startThingReview();
        try {
            review.work.git.run([
                'config',
                'commit.gpgsign',
                'true',
            ]);
            review.work.git.run([
                'config',
                'gpg.program',
                'false',
            ]);
            const error = await submitReview({
                session: review.session,
                verdict: ReviewVerdict.Comment,
            }).catch((caught: unknown) => caught);

            assert.instanceOf(error, Error);
            assert.deepEquals(
                {
                    message: error.message,
                    isPending: review.reportedStates.at(-1)?.isPending,
                    writes: review.forge.writes,
                },
                {
                    message: `Posted ${review.forge.reviews[0]?.url}, but committing what you read failed.`,
                    isPending: false,
                    writes: [FakeForgeWrite.CreateReview],
                },
            );
        } finally {
            review.cleanup();
        }
    });
});
