import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {fetchPullRequestCommits} from './pull-request-commits.js';
import {createPullRequestRepos} from './pull-request-repos.mock.js';

describe(fetchPullRequestCommits.name, () => {
    it("posts against the forge's head when it is available locally, and the fetched head when it is not", () => {
        const repos = createPullRequestRepos({
            baseFiles: {
                'a.txt': 'a\n',
            },
            headFiles: {
                'a.txt': 'changed\n',
            },
        });
        try {
            function postedHeadFor(headSha: string) {
                return fetchPullRequestCommits({
                    git: repos.work.git,
                    pullRequest: {
                        ...repos.pullRequest,
                        headSha,
                    },
                }).postedHeadSha;
            }

            assert.deepEquals(
                [
                    postedHeadFor(repos.headSha),
                    postedHeadFor(repos.baseSha),
                    postedHeadFor('b'.repeat(40)),
                ],
                [
                    repos.headSha,
                    repos.baseSha,
                    repos.headSha,
                ],
            );
        } finally {
            repos.cleanup();
        }
    });
});
