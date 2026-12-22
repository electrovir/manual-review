import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {RepoGit} from '../git/repo-git.js';
import {defaultGenericRules} from '../rules/generic/default-generic-rules.js';
import {readReviewProgress} from './review-progress.js';
import {createReviewSession} from './review-session.mock.js';
import {startReview} from './start-review.js';

describe(readReviewProgress.name, () => {
    it('finds no progress when no review was started', async () => {
        const review = createReviewSession({
            baseFiles: {},
            headFiles: {},
        });
        try {
            assert.deepEquals(
                await readReviewProgress({
                    git: review.work.git,
                    headBranch: 'feature',
                    configOverrides: review.session.configOverrides,
                }),
                {
                    commits: [],
                    unpostedMarkers: [],
                    rulesConfigError: undefined,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('lists the commits made on the review branch', async () => {
        const review = createReviewSession({
            headFiles: {
                'src/thing.ts': 'const thing = 2;\n',
                'src/thing.test.ts': 'test thing\n',
            },
            rulesConfig: {
                ruleSets: [
                    defaultGenericRules,
                ],
            },
        });
        try {
            const {copyPath} = await startReview({
                session: review.session,
                pr: review.pullRequest.url,
            });
            assert.isDefined(copyPath);
            const copyGit = new RepoGit(copyPath);

            assert.deepEquals(
                (
                    await readReviewProgress({
                        git: copyGit,
                        headBranch: 'feature',
                        configOverrides: review.session.configOverrides,
                    })
                ).commits.map((commit) => commit.replace(/^\w+ /, '')),
                [
                    'Commit all tests',
                ],
            );
        } finally {
            review.cleanup();
        }
    });
});
