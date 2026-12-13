import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createReviewSession} from './review-session.mock.js';
import {findCodeOwnership} from './run-review-rules.js';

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
            repoConfig: {
                loadCodeOwners() {
                    return {
                        'reviewer-person': ['src/mine.ts'],
                    };
                },
            },
        });
        try {
            assert.deepEquals(
                await findCodeOwnership({
                    session: review.session,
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
