import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ReviewVerdict} from 'forge-adapter';
import {FakeForge} from '../review-posting/fake-forge.mock.js';
import {findPreviousChangeRequests} from './previous-change-requests.js';

describe(findPreviousChangeRequests.name, () => {
    it("lists only the reviewer's change requests", async () => {
        const forge = new FakeForge({
            capabilities: [],
            changedFiles: [],
        });
        const requested = forge.addReview({
            commitSha: 'a',
            verdict: ReviewVerdict.RequestChanges,
        });
        forge.addReview({
            commitSha: 'a',
            verdict: ReviewVerdict.Approve,
        });

        assert.deepEquals(
            {
                reviewer: await findPreviousChangeRequests({
                    forge,
                    pullRequestNumber: 7,
                    reviewerName: 'REVIEWER-person',
                }),
                someoneElse: await findPreviousChangeRequests({
                    forge,
                    pullRequestNumber: 7,
                    reviewerName: 'someone-else',
                }),
            },
            {
                reviewer: {
                    reviewUrls: [requested.url],
                },
                someoneElse: {
                    reviewUrls: [],
                },
            },
        );
    });

    it('reports a failed lookup instead of throwing', async () => {
        assert.deepEquals(
            await findPreviousChangeRequests({
                forge: {
                    listReviews() {
                        return Promise.reject(new Error('forge is down'));
                    },
                },
                pullRequestNumber: 7,
                reviewerName: 'reviewer-person',
            }),
            {
                lookupError: 'forge is down',
            },
        );
    });
});
