import {assert} from '@augment-vir/assert';
import {type PartialWithUndefined} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createUtcFullDate} from 'date-vir';
import {
    forgeUserShape,
    PullRequestInclude,
    pullRequestIncludeShapes,
    pullRequestShape,
    ReviewState,
    ViewerReviewAction,
} from 'forge-adapter';
import {type OrderReviewCandidates} from '../config/config-shapes.js';
import {FakeForge} from '../review-posting/fake-forge.mock.js';
import {
    findNextPullRequest,
    pickNextPullRequest,
    type ReviewCandidate,
} from './pick-next-pull-request.js';

const reviewerName = 'reviewer-person';
const repo = {
    host: 'github.com',
    owner: 'example-owner',
    name: 'example-repo',
};

function createCandidate({
    number,
    action = ViewerReviewAction.ReviewRequested,
    latestReviewAt,
    ...overrides
}: Readonly<
    {
        number: number;
    } & PartialWithUndefined<{
        action: ViewerReviewAction;
        latestReviewAt: string;
    }> &
        Partial<ReviewCandidate>
>): ReviewCandidate {
    return {
        ...pullRequestShape.default,
        ...pullRequestIncludeShapes[PullRequestInclude.Reviews].default,
        ...pullRequestIncludeShapes[PullRequestInclude.ReadyAt].default,
        number,
        author: {
            ...forgeUserShape.default,
            username: 'author-person',
        },
        baseRepo: repo,
        headRepo: repo,
        baseBranch: 'dev',
        headBranch: `branch-${number}`,
        createdAt: createUtcFullDate('2026-01-01T00:00:00Z'),
        viewerReviewStatus: {
            ...pullRequestIncludeShapes[PullRequestInclude.Reviews].default.viewerReviewStatus,
            action,
            latestReview: latestReviewAt
                ? {
                      state: ReviewState.Commented,
                      submittedAt: createUtcFullDate(latestReviewAt),
                      commitSha: undefined,
                      isOnHead: false,
                  }
                : undefined,
        },
        ...overrides,
    };
}

async function pickNumber(
    pullRequests: ReadonlyArray<ReviewCandidate>,
    skipPullRequestNumber?: number | undefined,
    orderReviewCandidates?: OrderReviewCandidates | undefined,
) {
    return (
        await pickNextPullRequest({
            pullRequests,
            reviewerName,
            skipPullRequestNumber,
            orderReviewCandidates,
        })
    )?.number;
}

describe(pickNextPullRequest.name, () => {
    it('ranks primary reviewer over code owner over age, and never picks an assigned PR', async () => {
        const pullRequests = [
            createCandidate({
                number: 1,
                createdAt: createUtcFullDate('2025-01-01T00:00:00Z'),
            }),
            createCandidate({
                number: 2,
                body: `<!-- code owners start -->\n## Code Owners\n@${reviewerName}\n<!-- code owners end -->`,
            }),
            createCandidate({
                number: 3,
                body: `**Primary reviewer**: @${reviewerName}`,
            }),
            createCandidate({
                number: 4,
                body: `**Primary reviewer**: @${reviewerName}`,
                assignees: [
                    {
                        ...forgeUserShape.default,
                        username: reviewerName.toUpperCase(),
                    },
                ],
            }),
        ];

        assert.deepEquals(
            [
                await pickNumber(pullRequests),
                await pickNumber(pullRequests, 3),
                await pickNumber(pullRequests.slice(0, 1)),
            ],
            [
                3,
                2,
                1,
            ],
        );
    });

    it('breaks ties by when each PR was marked ready for review', async () => {
        assert.strictEquals(
            await pickNumber([
                createCandidate({
                    number: 20,
                    createdAt: createUtcFullDate('2025-01-01T00:00:00Z'),
                    markedReadyAt: createUtcFullDate('2026-02-01T00:00:00Z'),
                }),
                createCandidate({
                    number: 21,
                    createdAt: createUtcFullDate('2026-01-15T00:00:00Z'),
                }),
            ]),
            21,
        );
    });

    it('picks PRs never reviewed first, then the oldest review', async () => {
        const pullRequests = [
            createCandidate({
                number: 30,
                body: `primary reviewer: @${reviewerName}`,
                action: ViewerReviewAction.ReReviewRequested,
                latestReviewAt: '2026-03-02T00:00:00Z',
            }),
            createCandidate({
                number: 31,
                action: ViewerReviewAction.ReReviewRequested,
                latestReviewAt: '2026-03-01T00:00:00Z',
            }),
            createCandidate({
                number: 32,
                createdAt: createUtcFullDate('2026-06-01T00:00:00Z'),
            }),
        ];

        assert.deepEquals(
            [
                await pickNumber(pullRequests),
                await pickNumber(pullRequests, 32),
            ],
            [
                32,
                31,
            ],
        );
    });

    it('picks a never-reviewed PR whichever order the PRs are listed in', async () => {
        const reviewed = createCandidate({
            number: 33,
            action: ViewerReviewAction.ReReviewRequested,
            latestReviewAt: '2026-03-01T00:00:00Z',
        });
        const neverReviewed = createCandidate({
            number: 34,
        });

        assert.deepEquals(
            [
                await pickNumber([
                    reviewed,
                    neverReviewed,
                ]),
                await pickNumber([
                    neverReviewed,
                    reviewed,
                ]),
            ],
            [
                34,
                34,
            ],
        );
    });

    it('reaches a stacked child that needs review under a parent that does not', async () => {
        assert.strictEquals(
            await pickNumber([
                createCandidate({
                    number: 12,
                    isDraft: true,
                }),
                createCandidate({
                    number: 10,
                    action: ViewerReviewAction.Approved,
                }),
                createCandidate({
                    number: 11,
                    baseBranch: 'branch-10',
                }),
            ]),
            11,
        );
    });

    it('survives PRs stacked in a loop', async () => {
        assert.strictEquals(
            await pickNumber([
                createCandidate({
                    number: 40,
                    baseBranch: 'branch-41',
                }),
                createCandidate({
                    number: 41,
                    baseBranch: 'branch-40',
                }),
                /** 42 and 44 share a head branch, so 43 sits under both and 44 sits under 43. */
                createCandidate({
                    number: 42,
                    headBranch: 'shared',
                    action: ViewerReviewAction.Approved,
                }),
                createCandidate({
                    number: 43,
                    baseBranch: 'shared',
                    action: ViewerReviewAction.Approved,
                }),
                createCandidate({
                    number: 44,
                    headBranch: 'shared',
                    baseBranch: 'branch-43',
                }),
            ]),
            44,
        );
    });

    it('lists PRs that only stack on each other', async () => {
        const pullRequests = [
            createCandidate({
                number: 40,
                baseBranch: 'branch-41',
            }),
            createCandidate({
                number: 41,
                baseBranch: 'branch-40',
            }),
        ];

        assert.deepEquals(
            [
                await pickNumber(pullRequests),
                await pickNumber(pullRequests, 40),
            ],
            [
                40,
                41,
            ],
        );
    });

    it('finds nothing when every PR is settled', async () => {
        assert.isUndefined(
            await pickNumber([
                createCandidate({
                    number: 50,
                    action: ViewerReviewAction.ChangesRequested,
                }),
                createCandidate({
                    number: 51,
                    action: ViewerReviewAction.Commented,
                }),
            ]),
        );
    });

    it('lets orderReviewCandidates drop and reorder PRs before picking', async () => {
        const pullRequests = [
            createCandidate({
                number: 70,
                createdAt: createUtcFullDate('2025-01-01T00:00:00Z'),
            }),
            createCandidate({
                number: 71,
            }),
            createCandidate({
                number: 72,
            }),
        ];

        assert.deepEquals(
            [
                await pickNumber(pullRequests, undefined, ({candidates}) => {
                    return candidates.filter((candidate) => candidate.number !== 70).toReversed();
                }),
                await pickNumber(pullRequests, undefined, () => {
                    return Promise.resolve([]);
                }),
            ],
            [
                72,
                undefined,
            ],
        );
    });

    it('fails with a usage error when orderReviewCandidates throws', async () => {
        await assert.throws(
            pickNumber(
                [
                    createCandidate({
                        number: 73,
                    }),
                ],
                undefined,
                () => {
                    throw new Error('bad sort');
                },
            ),
            {
                matchMessage: "The rules config's orderReviewCandidates failed: bad sort",
            },
        );
    });
});

describe(findNextPullRequest.name, () => {
    function createSearchForge() {
        const forge = new FakeForge({
            capabilities: [],
            changedFiles: [],
        });
        forge.searchResults.push(
            createCandidate({
                number: 60,
                action: ViewerReviewAction.ChangesRequested,
            }),
            createCandidate({
                number: 61,
            }),
        );
        return forge;
    }

    it('picks from what the forge search finds', async () => {
        assert.strictEquals(
            (
                await findNextPullRequest({
                    forge: createSearchForge(),
                    reviewerName,
                    skipPullRequestNumber: undefined,
                    orderReviewCandidates: undefined,
                })
            )?.number,
            61,
        );
    });

    it('searches every repo when the forge is not bound to one', async () => {
        const forge = createSearchForge();
        Object.defineProperty(forge, 'repo', {
            value: undefined,
        });

        assert.strictEquals(
            (
                await findNextPullRequest({
                    forge,
                    reviewerName,
                    skipPullRequestNumber: 61,
                    orderReviewCandidates: undefined,
                })
            )?.number,
            undefined,
        );
    });
});
