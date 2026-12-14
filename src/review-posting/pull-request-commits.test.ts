import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {fetchPullRequestCommits} from './pull-request-commits.js';
import {createPullRequestRepos} from './pull-request-repos.mock.js';

const pullRequestFiles = {
    baseFiles: {
        'a.txt': 'a\n',
    },
    headFiles: {
        'a.txt': 'changed\n',
    },
};

describe(fetchPullRequestCommits.name, () => {
    it("posts against the forge's head when it is available locally, and the fetched head when it is not", () => {
        const repos = createPullRequestRepos(pullRequestFiles);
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

    it("fetches only the commit that isn't available locally", () => {
        const repos = createPullRequestRepos(pullRequestFiles);
        try {
            const missingSha = 'b'.repeat(40);
            const fetchedCommits = {
                baseSha: repos.baseSha,
                postedHeadSha: repos.headSha,
            };

            assert.deepEquals(
                [
                    fetchPullRequestCommits({
                        git: repos.work.git,
                        pullRequest: {
                            ...repos.pullRequest,
                            headRef: 'missing',
                            baseSha: missingSha,
                        },
                    }),
                    fetchPullRequestCommits({
                        git: repos.work.git,
                        pullRequest: {
                            ...repos.pullRequest,
                            baseBranch: 'missing',
                            baseSha: repos.baseSha,
                            headSha: missingSha,
                        },
                    }),
                ],
                [
                    fetchedCommits,
                    fetchedCommits,
                ],
            );
        } finally {
            repos.cleanup();
        }
    });

    it("doesn't fetch when the forge's head and base are both available locally", () => {
        const repos = createPullRequestRepos(pullRequestFiles);
        try {
            repos.work.git.run([
                'remote',
                'set-url',
                'origin',
                `${repos.work.dir}-missing`,
            ]);

            assert.deepEquals(
                fetchPullRequestCommits({
                    git: repos.work.git,
                    pullRequest: {
                        ...repos.pullRequest,
                        baseSha: repos.baseSha,
                    },
                }),
                {
                    baseSha: repos.baseSha,
                    postedHeadSha: repos.headSha,
                },
            );
        } finally {
            repos.cleanup();
        }
    });
});
