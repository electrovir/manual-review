import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {PullRequestState} from 'forge-adapter';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {
    assertReviewablePullRequest,
    getPullRequestById,
    getPullRequestForBranch,
} from './pull-request-lookup.js';
import {createReviewSession} from './review-session.mock.js';

function createLookupSession() {
    return createReviewSession({
        baseFiles: {},
        headFiles: {},
    });
}

describe(getPullRequestById.name, () => {
    it('rejects an id that is neither a number nor a URL without asking the forge', async () => {
        await assert.throws(
            getPullRequestById({
                forge: {
                    getPullRequest() {
                        throw new Error('The forge should not be asked.');
                    },
                },
                id: 'abc',
            }),
            {
                matchConstructor: ManualReviewError,
                matchMessage: "'abc' isn't a pull request number or URL.",
            },
        );
    });

    it('finds a pull request by number, digit string, or URL', async () => {
        const review = createLookupSession();
        try {
            const numbers = await Promise.all(
                [
                    7,
                    '7',
                    review.pullRequest.url,
                ].map(async (id) => {
                    return (
                        await getPullRequestById({
                            forge: review.forge,
                            id,
                        })
                    ).number;
                }),
            );

            assert.deepEquals(
                numbers,
                [
                    7,
                    7,
                    7,
                ],
            );
        } finally {
            review.cleanup();
        }
    });

    it('throws when no pull request matches', async () => {
        const review = createLookupSession();
        try {
            await assert.throws(
                getPullRequestById({
                    forge: review.forge,
                    id: 99,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: "No pull request matches '99'.",
                },
            );
        } finally {
            review.cleanup();
        }
    });
});

describe(getPullRequestForBranch.name, () => {
    it("finds a branch's pull request and throws when it has none", async () => {
        const review = createLookupSession();
        try {
            const found = await getPullRequestForBranch({
                forge: review.forge,
                headBranch: 'feature',
            });

            assert.strictEquals(found.number, 7);
            await assert.throws(
                getPullRequestForBranch({
                    forge: review.forge,
                    headBranch: 'other',
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: "Branch 'other' has no pull request.",
                },
            );
        } finally {
            review.cleanup();
        }
    });
});

describe(assertReviewablePullRequest.name, () => {
    it('refuses a closed pull request and one from a fork', () => {
        const review = createLookupSession();
        try {
            const reasons = [
                {
                    state: PullRequestState.Closed,
                },
                {
                    isCrossRepository: true,
                },
            ].map((override) => {
                try {
                    assertReviewablePullRequest({
                        ...review.pullRequest,
                        ...override,
                    });
                    return undefined;
                } catch (error) {
                    return error instanceof ManualReviewError ? error.reason : undefined;
                }
            });

            assert.deepEquals(reasons, [
                ManualReviewErrorReason.NoPullRequest,
                ManualReviewErrorReason.Usage,
            ]);
        } finally {
            review.cleanup();
        }
    });
});
