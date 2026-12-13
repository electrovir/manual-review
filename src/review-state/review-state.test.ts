import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createPullRequestFixture} from '../review-posting/fake-forge.mock.js';
import {createReviewStateReporter, ReviewStatus} from './review-state.js';

describe(createReviewStateReporter.name, () => {
    it('keeps a callback error instead of throwing it', async () => {
        const reporter = createReviewStateReporter({
            onReviewStateChange() {
                throw new Error('callback broke');
            },
            pullRequest: createPullRequestFixture({
                number: 7,
                headRef: 'feature',
                baseBranch: 'dev',
                headSha: 'abc',
            }),
            copyPath: undefined,
        });
        await reporter.report({
            status: ReviewStatus.Started,
            headSha: undefined,
            isPending: true,
        });

        assert.deepEquals(reporter.errors, [
            'callback broke',
        ]);
    });
});
