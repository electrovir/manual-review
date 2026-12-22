import {assert} from '@augment-vir/assert';
import {type PartialDeep} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ReviewVerdict} from 'forge-adapter';
import {type StartReviewResult} from '../review-actions/start-review.js';
import {CommentAnchorKind} from '../review-posting/anchor-messages.js';
import {type ReviewSubmission} from '../review-posting/build-review-submission.js';
import {
    formatDiscarded,
    formatReviewState,
    formatStartResult,
    formatSubmission,
    formatSubmitResult,
} from './format-results.js';

/** Only the fields the formatters read, so fixtures skip the rest of the real result. */
function createStartResult(overrides: Readonly<PartialDeep<StartReviewResult>> = {}) {
    return {
        pullRequest: {
            number: 7,
            url: 'https://forge.example.test/pull/7',
        },
        reviewBranch: 'review__feature',
        copyPath: undefined,
        branchSetup: {
            stashMessage: undefined,
            conflictedFiles: [],
        },
        ruleCommits: [],
        isFullStageUndone: false,
        ruleNotes: [],
        codeOwnership: undefined,
        previousChangeRequests: {
            reviewUrls: [],
        },
        ...overrides,
    } satisfies PartialDeep<StartReviewResult> as unknown as StartReviewResult;
}

const oneHiddenFile = {
    ownedFiles: [
        'src/app.test.ts',
    ],
    hiddenFileCount: 1,
};

const reviewingLine = 'Reviewing #7 https://forge.example.test/pull/7 on review__feature.';

describe(formatStartResult.name, () => {
    it('says no rule committed anything for a plain start', () => {
        assert.deepEquals(formatStartResult(createStartResult()), {
            success: [
                reviewingLine,
                'No rule committed anything.',
            ].join('\n'),
            warnings: [],
        });
    });

    it('lists everything that happened', () => {
        assert.deepEquals(
            formatStartResult(
                createStartResult({
                    copyPath: '/copies/widget/7',
                    branchSetup: {
                        stashMessage: 'saved work',
                        conflictedFiles: ['src/a.ts'],
                    },
                    ruleCommits: [
                        {
                            ruleName: 'format',
                            commitShas: [
                                'abc',
                                'def',
                            ],
                        },
                    ],
                    ruleNotes: [
                        {
                            ruleName: 'moves',
                            notes: [
                                'buildRow: could not rebuild its signature',
                                'src/b.ts: left alone',
                            ],
                        },
                    ],
                    codeOwnership: {
                        hiddenFileCount: 3,
                    },
                    previousChangeRequests: {
                        reviewUrls: ['https://forge.example.test/review/1'],
                    },
                }),
            ),
            {
                success: [
                    reviewingLine,
                    'Review copy: /copies/widget/7',
                    "Stashed this checkout's uncommitted changes as 'saved work'.",
                    'A rebase conflict put these files fully back up for review:',
                    '    src/a.ts',
                    'Committed away:',
                    '    format (2)',
                    'Rules left these for review:',
                    '    moves',
                    '        buildRow: could not rebuild its signature',
                    '        src/b.ts: left alone',
                    "Hid 3 file(s) you don't own. Pass --all-files to see them.",
                    'You requested changes before:',
                    '    https://forge.example.test/review/1',
                ].join('\n'),
                warnings: [],
            },
        );
    });

    it('warns when the earlier reviews could not be looked up', () => {
        assert.deepEquals(
            formatStartResult(
                createStartResult({
                    previousChangeRequests: {
                        lookupError: 'rate limited',
                    },
                }),
            ),
            {
                success: [
                    reviewingLine,
                    'No rule committed anything.',
                ].join('\n'),
                warnings: [
                    "Couldn't look up your earlier reviews: rate limited",
                ],
            },
        );
    });

    it('explains an undone full stage', () => {
        assert.deepEquals(
            formatStartResult(
                createStartResult({
                    isFullStageUndone: true,
                }),
            ),
            {
                success: [
                    reviewingLine,
                    'Every change was mechanical, so the staging was undone and the whole diff is unstaged.',
                ].join('\n'),
                warnings: [],
            },
        );
    });

    it('says an undone full stage kept the files owned by others hidden', () => {
        assert.deepEquals(
            formatStartResult(
                createStartResult({
                    isFullStageUndone: true,
                    ruleCommits: [
                        {
                            ruleName: 'core/unowned-files',
                            commitShas: [
                                'abc123',
                            ],
                        },
                    ],
                    codeOwnership: oneHiddenFile,
                }),
            ),
            {
                success: [
                    reviewingLine,
                    'Every change in the files you own was mechanical, so their staging was undone and they are fully unstaged.',
                    "Hid 1 file(s) you don't own. Pass --all-files to see them.",
                ].join('\n'),
                warnings: [],
            },
        );
    });

    it('does not say files were hidden when an undone full stage kept no commit', () => {
        assert.deepEquals(
            formatStartResult(
                createStartResult({
                    isFullStageUndone: true,
                    codeOwnership: oneHiddenFile,
                }),
            ),
            {
                success: [
                    reviewingLine,
                    'Nothing was left to review in the files you own, so the staging was undone and the whole diff is unstaged.',
                ].join('\n'),
                warnings: [],
            },
        );
    });
});

const comment = {
    anchorKind: CommentAnchorKind.Line,
    path: 'src/thing.ts',
    line: 2,
    body: 'rename this\nplease',
    origin: {
        path: 'src/thing.ts',
        line: 2,
    },
};

function createSubmission(overrides: Readonly<PartialDeep<ReviewSubmission>> = {}) {
    return {
        pullRequestNumber: 7,
        verdict: ReviewVerdict.Comment,
        isHeadMoved: false,
        unreadCommits: [],
        body: undefined,
        comments: [],
        issueComments: [],
        ...overrides,
    } satisfies PartialDeep<ReviewSubmission> as unknown as ReviewSubmission;
}

describe(formatSubmission.name, () => {
    it('shows an empty review', () => {
        assert.strictEquals(
            formatSubmission(createSubmission()),
            'Review of #7: comment\nNo comments.',
        );
    });

    it('shows the summary, unread commits, and every comment', () => {
        assert.strictEquals(
            formatSubmission(
                createSubmission({
                    body: 'looks close\nmostly',
                    isHeadMoved: true,
                    unreadCommits: ['abc1234 fix typo'],
                    comments: [comment],
                    issueComments: [
                        {
                            ...comment,
                            origin: {
                                path: 'src/other.ts',
                                line: undefined,
                            },
                            body: 'general',
                        },
                    ],
                }),
            ),
            [
                'Review of #7: comment',
                '    looks close',
                '    mostly',
                "Commits pushed since you started, which you haven't read:",
                '    abc1234 fix typo',
                'src/thing.ts:2',
                '    rename this',
                '    please',
                'src/other.ts',
                '    general',
            ].join('\n'),
        );
    });
});

describe(formatSubmitResult.name, () => {
    it('reports the posted review, its commit, and removed copies', () => {
        assert.deepEquals(
            [
                formatSubmitResult({
                    postedReview: {
                        url: 'https://forge.example.test/reviews/1',
                    },
                    reviewCommit: 'abc123',
                    removedCopies: [
                        {
                            path: '/copies/widget/3',
                            prUrl: 'https://forge.example.test/pull/3',
                        },
                    ],
                } satisfies PartialDeep<
                    Parameters<typeof formatSubmitResult>[0]
                > as unknown as Parameters<typeof formatSubmitResult>[0]),
                formatSubmitResult({
                    postedReview: {
                        url: 'https://forge.example.test/reviews/2',
                    },
                    reviewCommit: undefined,
                    removedCopies: [],
                } satisfies PartialDeep<
                    Parameters<typeof formatSubmitResult>[0]
                > as unknown as Parameters<typeof formatSubmitResult>[0]),
            ],
            [
                [
                    'Posted https://forge.example.test/reviews/1',
                    'Committed what you read as abc123.',
                    'Removed the review copy for merged https://forge.example.test/pull/3.',
                ].join('\n'),
                'Posted https://forge.example.test/reviews/2\nNothing was left to commit.',
            ],
        );
    });
});

type ReviewState = NonNullable<Parameters<typeof formatReviewState>[0]>;

function createReviewState(overrides: Readonly<PartialDeep<ReviewState>> = {}) {
    return {
        headBranch: 'feature',
        reviewBranch: 'review__feature',
        copyPath: undefined,
        pullRequest: {
            number: 7,
            url: 'https://forge.example.test/pull/7',
        },
        unreviewedFiles: ['a.ts'],
        unpostedMarkers: [],
        ...overrides,
    } satisfies PartialDeep<ReviewState> as unknown as ReviewState;
}

describe(formatReviewState.name, () => {
    it('says when no review is checked out', () => {
        assert.strictEquals(formatReviewState(undefined), 'No review is checked out.');
    });

    it('shows a review with its copy and unposted comments', () => {
        assert.strictEquals(
            formatReviewState(
                createReviewState({
                    copyPath: '/copies/widget/7',
                    unpostedMarkers: [
                        {
                            path: 'a.ts',
                            line: 4,
                        },
                    ],
                }),
            ),
            [
                reviewingLine,
                'Review copy: /copies/widget/7',
                '1 file(s) left to read.',
                'Unposted review comments:',
                '    a.ts:4',
            ].join('\n'),
        );
    });

    it("says when the review's rules config did not load", () => {
        assert.strictEquals(
            formatReviewState(
                createReviewState({
                    rulesConfigError: 'Failed to load the rules config: broken',
                }),
            ),
            [
                reviewingLine,
                '1 file(s) left to read.',
                'Failed to load the rules config: broken',
                'Only review comments that use the default markers are found.',
            ].join('\n'),
        );
    });

    it('notes a review whose pull request is gone', () => {
        assert.strictEquals(
            formatReviewState(
                createReviewState({
                    pullRequest: undefined,
                }),
            ),
            [
                "Reviewing 'feature' on review__feature, which no longer has a pull request.",
                '1 file(s) left to read.',
            ].join('\n'),
        );
    });
});

describe(formatDiscarded.name, () => {
    it('counts discarded commits and lists discarded comments', () => {
        assert.deepEquals(
            [
                formatDiscarded({
                    commits: [
                        'abc one',
                        'def two',
                    ],
                    unpostedMarkers: [
                        {
                            path: 'a.ts',
                            line: 4,
                        },
                    ],
                    rulesConfigError: undefined,
                }),
                formatDiscarded({
                    commits: [],
                    unpostedMarkers: [],
                    rulesConfigError: undefined,
                }),
            ],
            [
                'Discarded 2 reviewed commit(s).\nDiscarded unposted review comments:\n    a.ts:4',
                'Discarded 0 reviewed commit(s).',
            ],
        );
    });
});
