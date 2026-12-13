import {assert} from '@augment-vir/assert';
import {getObjectTypedValues} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ForgeCapability, ReviewState, ReviewVerdict} from 'forge-adapter';
import {CommentAnchorKind, type AnchoredComment} from './anchor-messages.js';
import {type ReviewSubmission} from './build-review-submission.js';
import {FakeForge, FakeForgeWrite} from './fake-forge.mock.js';
import {postReviewSubmission} from './post-review-submission.js';

const commitSha = 'a'.repeat(40);

function createComment(body: string, anchorKind = CommentAnchorKind.Line): AnchoredComment {
    return {
        path: 'src/thing.ts',
        line: 3,
        body,
        anchorKind,
        origin: {
            path: 'src/thing.ts',
            line: 3,
        },
    };
}

function createSubmission(overrides: Partial<ReviewSubmission> = {}): ReviewSubmission {
    return {
        pullRequestNumber: 7,
        verdict: ReviewVerdict.RequestChanges,
        postedHeadSha: commitSha,
        reviewedHeadSha: commitSha,
        isHeadMoved: false,
        unreadCommits: [],
        body: 'Summary.',
        comments: [createComment('first')],
        issueComments: [],
        pendingReview: undefined,
        markerLineEdits: [],
        ...overrides,
    };
}

function createForge() {
    return new FakeForge({
        capabilities: [ForgeCapability.AddPendingReviewComments],
        changedFiles: [],
    });
}

describe(postReviewSubmission.name, () => {
    it('creates one review with the verdict, summary, and comments', async () => {
        const forge = createForge();

        const posted = await postReviewSubmission({
            forge,
            submission: createSubmission(),
        });

        assert.deepEquals(
            [
                posted.id,
                forge.writes,
                forge.reviews.map((review) => {
                    return [
                        review.state,
                        review.body,
                        review.commitSha,
                    ];
                }),
                getObjectTypedValues(forge.reviewComments)
                    .flat()
                    .map((comment) => {
                        return [
                            comment.path,
                            comment.line,
                            comment.body,
                        ];
                    }),
            ],
            [
                'review-1',
                [FakeForgeWrite.CreateReview],
                [
                    [
                        ReviewState.ChangesRequested,
                        'Summary.',
                        commitSha,
                    ],
                ],
                [
                    [
                        'src/thing.ts',
                        3,
                        'first',
                    ],
                ],
            ],
        );
    });

    it('counts a create that threw after the forge made the review as done, without a second review', async () => {
        const forge = createForge();
        forge.writeFailures[FakeForgeWrite.CreateReview] = {
            landed: true,
        };

        const posted = await postReviewSubmission({
            forge,
            submission: createSubmission(),
        });

        assert.deepEquals(
            [
                posted.id,
                forge.writes,
                forge.reviews.length,
            ],
            [
                'review-1',
                [FakeForgeWrite.CreateReview],
                1,
            ],
        );
    });

    it('rethrows a create that threw before the forge made anything', async () => {
        const forge = createForge();
        forge.writeFailures[FakeForgeWrite.CreateReview] = {
            landed: false,
        };

        await assert.throws(
            postReviewSubmission({
                forge,
                submission: createSubmission(),
            }),
            {
                matchMessage: 'createReview failed',
            },
        );
        assert.isLengthExactly(forge.reviews, 0);
    });

    it('adds only the comments a pending review lacks, then submits it', async () => {
        const forge = createForge();
        const pending = forge.addReview({
            commitSha,
            body: 'Summary.',
            comments: [
                {
                    path: 'src/thing.ts',
                    line: 3,
                    body: 'first',
                },
            ],
        });

        await postReviewSubmission({
            forge,
            submission: createSubmission({
                comments: [
                    createComment('first'),
                    createComment('second'),
                ],
                pendingReview: {
                    id: pending.id,
                    body: pending.body,
                    commitSha,
                    comments: forge.reviewComments[pending.id] ?? [],
                },
            }),
        });

        assert.deepEquals(
            [
                forge.writes,
                forge.reviewComments[pending.id]?.map((comment) => comment.body),
                forge.reviews.map((review) => review.state),
            ],
            [
                [
                    FakeForgeWrite.AddPendingReviewComments,
                    FakeForgeWrite.SubmitPendingReview,
                ],
                [
                    'first',
                    'second',
                ],
                [ReviewState.ChangesRequested],
            ],
        );
    });

    it('counts a pending-review write that threw after it landed as done, and rethrows one that did not', async () => {
        const forge = createForge();
        const pending = forge.addReview({
            commitSha,
        });
        const submission = createSubmission({
            pendingReview: {
                id: pending.id,
                body: '',
                commitSha,
                comments: [],
            },
        });
        forge.writeFailures = {
            [FakeForgeWrite.AddPendingReviewComments]: {
                landed: true,
            },
            [FakeForgeWrite.SubmitPendingReview]: {
                landed: true,
            },
        };

        await postReviewSubmission({
            forge,
            submission,
        });

        assert.deepEquals(
            [
                forge.writes,
                forge.reviews[0]?.state,
            ],
            [
                [
                    FakeForgeWrite.AddPendingReviewComments,
                    FakeForgeWrite.SubmitPendingReview,
                ],
                ReviewState.ChangesRequested,
            ],
        );

        const otherForge = createForge();
        const otherPending = otherForge.addReview({
            commitSha,
        });
        otherForge.writeFailures = {
            [FakeForgeWrite.AddPendingReviewComments]: {
                landed: false,
            },
        };
        await assert.throws(
            postReviewSubmission({
                forge: otherForge,
                submission: createSubmission({
                    pendingReview: {
                        id: otherPending.id,
                        body: '',
                        commitSha,
                        comments: [],
                    },
                }),
            }),
            {
                matchMessage: 'addPendingReviewComments failed',
            },
        );
        assert.deepEquals(otherForge.writes, [FakeForgeWrite.AddPendingReviewComments]);
    });

    it('posts conversation comments after the review, once each even when a write threw after landing', async () => {
        const forge = createForge();
        forge.writeFailures[FakeForgeWrite.CreateIssueComment] = {
            landed: true,
        };

        await postReviewSubmission({
            forge,
            submission: createSubmission({
                comments: [],
                issueComments: [createComment('loose', CommentAnchorKind.IssueComment)],
            }),
        });

        assert.deepEquals(
            [
                forge.writes,
                forge.issueComments.map((comment) => comment.body),
            ],
            [
                [
                    FakeForgeWrite.CreateReview,
                    FakeForgeWrite.CreateIssueComment,
                ],
                ['loose'],
            ],
        );
    });

    it('keeps the pending review body when the submission has none, and rethrows when the forge no longer has the review', async () => {
        const forge = createForge();
        const pending = forge.addReview({
            commitSha,
            body: 'Existing body.',
        });
        await postReviewSubmission({
            forge,
            submission: createSubmission({
                body: undefined,
                comments: [],
                pendingReview: {
                    id: pending.id,
                    body: 'Existing body.',
                    commitSha,
                    comments: [],
                },
            }),
        });
        assert.deepEquals(
            [
                forge.reviews[0]?.state,
                forge.reviews[0]?.body,
            ],
            [
                ReviewState.ChangesRequested,
                'Existing body.',
            ],
        );

        const goneForge = createForge();
        const gone = goneForge.addReview({
            commitSha,
        });
        goneForge.writeFailures = {
            [FakeForgeWrite.SubmitPendingReview]: {
                landed: false,
            },
        };
        goneForge.reviews = [];
        await assert.throws(
            postReviewSubmission({
                forge: goneForge,
                submission: createSubmission({
                    comments: [],
                    pendingReview: {
                        id: gone.id,
                        body: '',
                        commitSha,
                        comments: [],
                    },
                }),
            }),
            {
                matchMessage: 'submitPendingReview failed',
            },
        );
    });
});
