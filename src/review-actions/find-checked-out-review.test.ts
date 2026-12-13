import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {findCheckedOutReview, requireCheckedOutReview} from './find-checked-out-review.js';
import {createReviewSession} from './review-session.mock.js';

describe(findCheckedOutReview.name, () => {
    it('finds nothing when HEAD is detached', async () => {
        const review = createReviewSession({
            baseFiles: {},
            headFiles: {},
        });
        try {
            review.work.git.run([
                'checkout',
                '--quiet',
                '--detach',
            ]);

            assert.isUndefined(await findCheckedOutReview(review.session));
        } finally {
            review.cleanup();
        }
    });
});

describe(requireCheckedOutReview.name, () => {
    it('throws when no review is checked out', async () => {
        const review = createReviewSession({
            baseFiles: {},
            headFiles: {},
        });
        try {
            const error = await requireCheckedOutReview(review.session).catch(
                (caught: unknown) => caught,
            );

            assert.instanceOf(error, ManualReviewError);
            assert.deepEquals(
                {
                    reason: error.reason,
                    message: error.message,
                },
                {
                    reason: ManualReviewErrorReason.NotReviewBranch,
                    message:
                        "'review' isn't a review branch, and no review copy has its review. Run start first.",
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it("names HEAD when it isn't on a branch", async () => {
        const review = createReviewSession({
            baseFiles: {},
            headFiles: {},
        });
        try {
            review.work.git.run([
                'checkout',
                '--quiet',
                '--detach',
            ]);

            await assert.throws(requireCheckedOutReview(review.session), {
                matchConstructor: ManualReviewError,
                matchMessage: "'HEAD' isn't a review branch",
            });
        } finally {
            review.cleanup();
        }
    });
});
