import {awaitedForEach, selectFrom, wrapInTry, type SelectFrom} from '@augment-vir/common';
import {ReviewState, type GitForge, type Review, type ReviewComment} from 'forge-adapter';
import {type AnchoredComment} from './anchor-messages.js';
import {type ReviewSubmission} from './build-review-submission.js';

/**
 * Runs a forge write that is never retried, because a forge can fail the request after performing
 * the write. After a throw, `didLand` reads what the forge documents for that write, and a write it
 * finds is done, not failed.
 */
async function runWrite<Result>({
    write,
    didLand,
}: Readonly<{
    write: () => Promise<Result>;
    didLand: () => Promise<Result | undefined>;
}>): Promise<Result> {
    try {
        return await write();
    } catch (error) {
        const landed = await wrapInTry(didLand, {
            fallbackValue: undefined,
        });
        if (landed == undefined) {
            throw error;
        }
        return landed;
    }
}

async function listOwnReviews({
    forge,
    pullRequestNumber,
}: Readonly<{
    forge: GitForge;
    pullRequestNumber: number;
}>) {
    const [
        currentUser,
        {items},
    ] = await Promise.all([
        forge.getCurrentUser(),
        forge.listReviews({
            pullRequestNumber,
        }),
    ]);
    return items.filter((review) => review.author?.username === currentUser.username);
}

function toForgeComment(comment: Readonly<AnchoredComment>) {
    return selectFrom(comment, {
        path: true,
        line: true,
        body: true,
    });
}

function isSameComment({
    comment,
    other,
}: Readonly<{
    comment: Readonly<SelectFrom<ReviewComment, {path: true; line: true; body: true}>>;
    other: Readonly<SelectFrom<ReviewComment, {path: true; line: true; body: true}>>;
}>) {
    return (
        comment.path === other.path && comment.line === other.line && comment.body === other.body
    );
}

async function createSubmittedReview({
    forge,
    submission,
}: Readonly<{
    forge: GitForge;
    submission: Readonly<ReviewSubmission>;
}>) {
    const ownReviewsBefore = await listOwnReviews({
        forge,
        pullRequestNumber: submission.pullRequestNumber,
    });

    return await runWrite<Review>({
        async write() {
            return await forge.createReview({
                pullRequestNumber: submission.pullRequestNumber,
                commitSha: submission.postedHeadSha,
                verdict: submission.verdict,
                body: submission.body,
                comments: submission.comments.map(toForgeComment),
            });
        },
        async didLand() {
            return (
                await listOwnReviews({
                    forge,
                    pullRequestNumber: submission.pullRequestNumber,
                })
            ).find((review) => !ownReviewsBefore.some((before) => before.id === review.id));
        },
    });
}

async function finishPendingReview({
    forge,
    submission,
    pendingReview,
}: Readonly<{
    forge: GitForge;
    submission: Readonly<ReviewSubmission>;
    pendingReview: NonNullable<ReviewSubmission['pendingReview']>;
}>) {
    const newComments = submission.comments.filter((comment) => {
        return !pendingReview.comments.some((existing) => {
            return isSameComment({
                comment,
                other: existing,
            });
        });
    });

    if (newComments.length) {
        await runWrite({
            async write() {
                return await forge.addPendingReviewComments({
                    pullRequestNumber: submission.pullRequestNumber,
                    reviewId: pendingReview.id,
                    comments: newComments.map(toForgeComment),
                });
            },
            async didLand() {
                const present = (
                    await forge.listReviewComments({
                        pullRequestNumber: submission.pullRequestNumber,
                        reviewId: pendingReview.id,
                    })
                ).items;
                return newComments.every((comment) => {
                    return present.some((existing) => {
                        return isSameComment({
                            comment,
                            other: existing,
                        });
                    });
                })
                    ? present
                    : undefined;
            },
        });
    }

    return await runWrite<Review>({
        async write() {
            return await forge.submitPendingReview({
                pullRequestNumber: submission.pullRequestNumber,
                reviewId: pendingReview.id,
                verdict: submission.verdict,
                body: submission.body,
                commitSha: submission.postedHeadSha,
            });
        },
        async didLand() {
            const review = await forge.getReview({
                pullRequestNumber: submission.pullRequestNumber,
                reviewId: pendingReview.id,
            });
            return review && review.state !== ReviewState.Pending ? review : undefined;
        },
    });
}

/**
 * Posts a built submission: the review, then the comments that go in the conversation. Writes to
 * the forge only; the working tree is the caller's.
 *
 * Each write is made once. When one throws, the forge is read to see whether the write landed
 * anyway, and a landed write counts as done.
 *
 * @category Internal
 */
export async function postReviewSubmission({
    forge,
    submission,
}: Readonly<{
    forge: GitForge;
    submission: Readonly<ReviewSubmission>;
}>): Promise<SelectFrom<Review, {id: true; url: true}>> {
    const review = submission.pendingReview
        ? await finishPendingReview({
              forge,
              submission,
              pendingReview: submission.pendingReview,
          })
        : await createSubmittedReview({
              forge,
              submission,
          });

    await awaitedForEach(submission.issueComments, async (comment) => {
        await runWrite({
            async write() {
                return await forge.createIssueComment({
                    pullRequestNumber: submission.pullRequestNumber,
                    body: comment.body,
                });
            },
            async didLand() {
                return (
                    await forge.listIssueComments({
                        pullRequestNumber: submission.pullRequestNumber,
                    })
                ).items.find((existing) => existing.body === comment.body);
            },
        });
    });

    return {
        id: review.id,
        url: review.url,
    };
}
