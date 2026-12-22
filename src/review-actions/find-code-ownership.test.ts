import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findCodeOwnership} from './find-code-ownership.js';
import {createReviewSession} from './review-session.mock.js';

describe(findCodeOwnership.name, () => {
    it('lists the owned files and counts the ones owned by others', async () => {
        const review = createReviewSession({
            baseFiles: {
                'src/mine.ts': 'const mine = 1;\n',
                'src/theirs.ts': 'const theirs = 1;\n',
            },
            headFiles: {
                'src/mine.ts': 'const mine = 2;\n',
                'src/theirs.ts': 'const theirs = 2;\n',
            },
        });
        try {
            assert.deepEquals(
                await findCodeOwnership({
                    loadCodeOwners() {
                        return {
                            'reviewer-person': ['src/mine.ts'],
                        };
                    },
                    reviewerName: review.session.reviewerName,
                    git: review.work.git,
                    pullRequest: review.pullRequest,
                    reviewBase: review.baseSha,
                    reviewedHead: review.headSha,
                }),
                {
                    ownedFiles: ['src/mine.ts'],
                    hiddenFileCount: 1,
                },
            );
        } finally {
            review.cleanup();
        }
    });
});
