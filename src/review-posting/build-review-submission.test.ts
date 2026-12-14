// cspell:word reveiw
import {assert} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {changedFileShape, ForgeCapability, ReviewVerdict} from 'forge-adapter';
import {ManualReviewError, ManualReviewErrorReason} from '../errors/manual-review.error.js';
import {CommentAnchorKind} from './anchor-messages.js';
import {buildReviewSubmission} from './build-review-submission.js';
import {type ExtraComment} from './collect-messages.js';
import {FakeForge} from './fake-forge.mock.js';
import {createPullRequestRepos} from './pull-request-repos.mock.js';

const markerTriggers = ['pr'];
const thingLines = createArray(10, (index) => `const line${index + 1} = ${index + 1};`);
const thingBase = `${thingLines.join('\n')}\n`;
const thingHead = `${thingLines.toSpliced(4, 1, 'const changed = 5;').join('\n')}\n`;
const untouched = 'const untouched = 1;\n';

function changedFile(path: string, hasLineDiff = true) {
    return {
        ...changedFileShape.default,
        path,
        hasLineDiff,
    };
}

async function build({
    capabilities = [],
    changedFiles = [changedFile('src/thing.ts')],
    verdict = ReviewVerdict.Comment,
    body,
    typeMarkers = '// pr: rename this\n',
    setUpForge,
    allowStrayEdits,
    extraComments,
    workingThing,
}: Readonly<{
    capabilities?: ReadonlyArray<ForgeCapability>;
    changedFiles?: ReadonlyArray<ReturnType<typeof changedFile>>;
    verdict?: ReviewVerdict;
    body?: string;
    /** Typed above line 5 of `src/thing.ts`; empty for none. */
    typeMarkers?: string;
    setUpForge?: (forge: FakeForge, headSha: string) => void;
    allowStrayEdits?: boolean;
    extraComments?: ReadonlyArray<ExtraComment>;
    /** Replaces the working tree's `src/thing.ts`, markers included. */
    workingThing?: string;
}> = {}) {
    const repos = createPullRequestRepos({
        baseFiles: {
            'src/thing.ts': thingBase,
            'src/untouched.ts': untouched,
        },
        headFiles: {
            'src/thing.ts': thingHead,
        },
    });
    try {
        const forge = new FakeForge({
            capabilities,
            changedFiles,
        });
        setUpForge?.(forge, repos.headSha);
        repos.work.write({
            'src/thing.ts':
                workingThing || thingHead.replace('const changed', `${typeMarkers}const changed`),
        });
        return await buildReviewSubmission({
            git: repos.work.git,
            forge,
            pullRequest: repos.pullRequest,
            reviewedHeadSha: repos.headSha,
            verdict,
            body,
            markerTriggers,
            allowStrayEdits,
            extraComments,
        });
    } finally {
        repos.cleanup();
    }
}

async function getError(promise: Promise<unknown>) {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    return undefined;
}

describe(buildReviewSubmission.name, () => {
    it('places a marker as a line comment and lists its marker lines for removal', async () => {
        const submission = await build();

        assert.deepEquals(
            submission.comments.map((comment) => {
                return {
                    path: comment.path,
                    line: comment.line,
                    body: comment.body,
                    anchorKind: comment.anchorKind,
                };
            }),
            [
                {
                    path: 'src/thing.ts',
                    line: 5,
                    body: 'rename this',
                    anchorKind: CommentAnchorKind.Line,
                },
            ],
        );
        assert.deepEquals(
            submission.markerLineEdits.map((edit) => {
                return [
                    edit.path,
                    edit.line,
                    edit.replacement,
                ];
            }),
            [
                [
                    'src/thing.ts',
                    5,
                    undefined,
                ],
            ],
        );
        assert.deepEquals(
            [
                submission.isHeadMoved,
                submission.unreadCommits,
                submission.issueComments,
                submission.pendingReview,
            ],
            [
                false,
                [],
                [],
                undefined,
            ],
        );
    });

    it('posts extra comments on the head lines their working-tree lines show, deleting no lines for them', async () => {
        const submission = await build({
            extraComments: [
                {
                    path: 'src/thing.ts',
                    line: 5,
                    body: ' on the marker line ',
                },
                {
                    path: 'src/thing.ts',
                    line: 8,
                    body: 'below the marker',
                },
            ],
        });

        assert.deepEquals(
            submission.comments.map((comment) => {
                return [
                    comment.line,
                    comment.body,
                ];
            }),
            [
                [
                    5,
                    'rename this',
                ],
                [
                    5,
                    'on the marker line',
                ],
                [
                    7,
                    'below the marker',
                ],
            ],
        );
        assert.deepEquals(
            submission.markerLineEdits.map((edit) => edit.line),
            [5],
        );
    });

    it('shifts an extra comment past removed lines and keeps it inside the head file', async () => {
        const submission = await build({
            allowStrayEdits: true,
            workingThing: thingHead.split('\n').toSpliced(1, 1).join('\n'),
            extraComments: [
                {
                    path: 'src/thing.ts',
                    line: 1,
                    body: 'before a removed line',
                },
                {
                    path: 'src/thing.ts',
                    line: 4,
                    body: 'after a removed line',
                },
                {
                    path: 'src/thing.ts',
                    line: 50,
                    body: 'past the end',
                },
                {
                    path: 'src/untouched.ts',
                    line: 1,
                    body: 'in an unchanged file',
                },
                {
                    path: 'src/missing.ts',
                    line: 3,
                    body: 'in a file the head lacks',
                },
            ],
        });

        assert.deepEquals(
            [
                ...submission.comments,
                ...submission.issueComments,
            ].map((comment) => {
                return [
                    comment.origin.path,
                    comment.origin.line,
                ];
            }),
            [
                [
                    'src/thing.ts',
                    1,
                ],
                [
                    'src/thing.ts',
                    5,
                ],
                [
                    'src/thing.ts',
                    10,
                ],
                [
                    'src/untouched.ts',
                    1,
                ],
                [
                    'src/missing.ts',
                    1,
                ],
            ],
        );
    });

    it('moves a comment onto the live head when the author pushed since the review began', async () => {
        const repos = createPullRequestRepos({
            baseFiles: {
                'src/thing.ts': thingBase,
            },
            headFiles: {
                'src/thing.ts': thingHead,
            },
        });
        try {
            repos.work.write({
                'src/thing.ts': thingHead.replace(
                    'const changed',
                    '// pr: rename this\nconst changed',
                ),
            });
            const pushedSha = repos.pushToHead({
                'src/thing.ts': `const added = 0;\nconst added2 = 0;\n${thingHead}`,
            });
            const submission = await buildReviewSubmission({
                git: repos.work.git,
                forge: new FakeForge({
                    capabilities: [],
                    changedFiles: [changedFile('src/thing.ts')],
                }),
                pullRequest: {
                    ...repos.pullRequest,
                    headSha: pushedSha,
                },
                reviewedHeadSha: repos.headSha,
                verdict: ReviewVerdict.Comment,
                body: undefined,
                markerTriggers,
                extraComments: [
                    {
                        path: 'src/thing.ts',
                        body: 'split this file',
                    },
                ],
            });

            assert.deepEquals(
                [
                    submission.isHeadMoved,
                    submission.unreadCommits.length,
                    submission.comments.map((comment) => comment.line),
                    submission.issueComments.map((comment) => comment.body),
                    submission.postedHeadSha === pushedSha,
                ],
                [
                    true,
                    1,
                    [7],
                    ['`src/thing.ts`:\n\nsplit this file'],
                    true,
                ],
            );
        } finally {
            repos.cleanup();
        }
    });

    it('keeps the anchor line of a marker in a file the pushed head no longer has', async () => {
        const repos = createPullRequestRepos({
            baseFiles: {
                'src/thing.ts': thingBase,
            },
            headFiles: {
                'src/thing.ts': thingHead,
            },
        });
        try {
            repos.work.write({
                'src/new.ts': '// pr: about this file\n',
            });
            const pushedSha = repos.pushToHead({
                'src/other.ts': untouched,
            });
            const submission = await buildReviewSubmission({
                git: repos.work.git,
                forge: new FakeForge({
                    capabilities: [],
                    changedFiles: [changedFile('src/thing.ts')],
                }),
                pullRequest: {
                    ...repos.pullRequest,
                    headSha: pushedSha,
                },
                reviewedHeadSha: repos.headSha,
                verdict: ReviewVerdict.Comment,
                body: undefined,
                markerTriggers,
            });

            assert.deepEquals(
                submission.comments.map((comment) => comment.origin),
                [
                    {
                        path: 'src/new.ts',
                        line: 1,
                    },
                ],
            );
        } finally {
            repos.cleanup();
        }
    });

    it('posts a conversation comment when the pull request has no diff to anchor on', async () => {
        const repos = createPullRequestRepos({
            baseFiles: {
                'src/thing.ts': thingBase,
            },
            headFiles: {},
        });
        try {
            repos.work.write({
                'src/thing.ts': `// pr: still wrong\n${thingBase}`,
            });
            const submission = await buildReviewSubmission({
                git: repos.work.git,
                forge: new FakeForge({
                    capabilities: [],
                    changedFiles: [],
                }),
                pullRequest: repos.pullRequest,
                reviewedHeadSha: repos.headSha,
                verdict: ReviewVerdict.Comment,
                body: undefined,
                markerTriggers,
            });

            assert.deepEquals(
                [
                    submission.comments,
                    submission.issueComments.map((comment) => comment.anchorKind),
                    submission.body,
                ],
                [
                    [],
                    [CommentAnchorKind.IssueComment],
                    'Reviewed.',
                ],
            );
        } finally {
            repos.cleanup();
        }
    });

    it('anchors a marker in a file the pull request emptied on its first line', async () => {
        const repos = createPullRequestRepos({
            baseFiles: {
                'src/thing.ts': thingBase,
            },
            headFiles: {
                'src/thing.ts': '',
            },
        });
        try {
            repos.work.write({
                'src/thing.ts': '// pr: why empty?\n',
            });
            const submission = await buildReviewSubmission({
                git: repos.work.git,
                forge: new FakeForge({
                    capabilities: [],
                    changedFiles: [changedFile('src/thing.ts')],
                }),
                pullRequest: repos.pullRequest,
                reviewedHeadSha: repos.headSha,
                verdict: ReviewVerdict.Comment,
                body: undefined,
                markerTriggers,
            });

            assert.deepEquals(
                submission.comments.map((comment) => {
                    return [
                        comment.line,
                        comment.anchorKind,
                    ];
                }),
                [
                    [
                        1,
                        CommentAnchorKind.Line,
                    ],
                ],
            );
        } finally {
            repos.cleanup();
        }
    });

    it('refuses stray edits with a tree mismatch listing them, unless allowed', async () => {
        const typeStray = {
            typeMarkers: '// reveiw: mistyped\n',
        };
        const error = await getError(build(typeStray));

        assert.instanceOf(error, ManualReviewError);
        assert.deepEquals(
            [
                error.reason,
                error.message.includes('// reveiw: mistyped'),
            ],
            [
                ManualReviewErrorReason.TreeMismatch,
                true,
            ],
        );
        assert.isLengthExactly(
            (
                await build({
                    ...typeStray,
                    allowStrayEdits: true,
                })
            ).comments,
            0,
        );
    });

    it('anchors a line outside the diff on the nearest changed line with a line prefix', async () => {
        const repos = createPullRequestRepos({
            baseFiles: {
                'src/thing.ts': thingBase,
            },
            headFiles: {
                'src/thing.ts': thingHead,
            },
        });
        try {
            repos.work.write({
                'src/thing.ts': thingHead.replace('const line10', '// pr: far away\nconst line10'),
            });
            const submission = await buildReviewSubmission({
                git: repos.work.git,
                forge: new FakeForge({
                    capabilities: [],
                    changedFiles: [changedFile('src/thing.ts')],
                }),
                pullRequest: repos.pullRequest,
                reviewedHeadSha: repos.headSha,
                verdict: ReviewVerdict.Comment,
                body: undefined,
                markerTriggers,
            });

            assert.deepEquals(
                submission.comments.map((comment) => {
                    return [
                        comment.line,
                        comment.body,
                        comment.anchorKind,
                    ];
                }),
                [
                    [
                        8,
                        'Line 10:\n\nfar away',
                        CommentAnchorKind.NearestLine,
                    ],
                ],
            );
        } finally {
            repos.cleanup();
        }
    });

    it('gives a file with no line diff a whole-file comment only when the forge supports them', async () => {
        const changedFiles = [
            changedFile('src/thing.ts', false),
        ];
        const withSupport = await build({
            changedFiles,
            capabilities: [ForgeCapability.FileReviewComments],
        });
        const withoutSupport = await build({
            changedFiles,
        });

        assert.deepEquals(
            [
                withSupport.comments.map((comment) => {
                    return [
                        comment.line,
                        comment.body,
                        comment.anchorKind,
                    ];
                }),
                withSupport.issueComments,
                withoutSupport.comments,
                withoutSupport.issueComments.map((comment) => {
                    return [
                        comment.body,
                        comment.anchorKind,
                    ];
                }),
            ],
            [
                [
                    [
                        undefined,
                        'Line 5:\n\nrename this',
                        CommentAnchorKind.WholeFile,
                    ],
                ],
                [],
                [],
                [
                    [
                        '`src/thing.ts` line 5:\n\nrename this',
                        CommentAnchorKind.IssueComment,
                    ],
                ],
            ],
        );
    });

    it('posts a whole-file extra comment on the file, or as a conversation comment without support', async () => {
        const extraComments = [
            {
                path: 'src/thing.ts',
                body: 'split this file',
            },
            {
                path: 'src/untouched.ts',
                body: 'unrelated',
            },
        ];
        const withSupport = await build({
            typeMarkers: '',
            extraComments,
            capabilities: [ForgeCapability.FileReviewComments],
        });
        const withoutSupport = await build({
            typeMarkers: '',
            extraComments,
        });

        assert.deepEquals(
            [
                withSupport.comments.map((comment) => {
                    return [
                        comment.path,
                        comment.line,
                        comment.body,
                        comment.anchorKind,
                    ];
                }),
                withoutSupport.issueComments.map((comment) => {
                    return [
                        comment.body,
                        comment.anchorKind,
                    ];
                }),
            ],
            [
                [
                    [
                        'src/thing.ts',
                        undefined,
                        'split this file',
                        CommentAnchorKind.WholeFile,
                    ],
                    [
                        'src/thing.ts',
                        undefined,
                        '`src/untouched.ts`:\n\nunrelated',
                        CommentAnchorKind.OtherFile,
                    ],
                ],
                [
                    [
                        '`src/thing.ts`:\n\nsplit this file',
                        CommentAnchorKind.IssueComment,
                    ],
                ],
            ],
        );
    });

    it('comments on another file when the pull request does not touch the commented one', async () => {
        const repos = createPullRequestRepos({
            baseFiles: {
                'src/thing.ts': thingBase,
                'src/untouched.ts': untouched,
            },
            headFiles: {
                'src/thing.ts': thingHead,
            },
        });
        try {
            repos.work.write({
                'src/untouched.ts': `// pr: about this file\n${untouched}`,
            });
            function build(canCommentOnFiles: boolean) {
                return buildReviewSubmission({
                    git: repos.work.git,
                    forge: new FakeForge({
                        capabilities: canCommentOnFiles ? [ForgeCapability.FileReviewComments] : [],
                        changedFiles: [changedFile('src/thing.ts')],
                    }),
                    pullRequest: repos.pullRequest,
                    reviewedHeadSha: repos.headSha,
                    verdict: ReviewVerdict.Comment,
                    body: undefined,
                    markerTriggers,
                });
            }

            assert.deepEquals(
                [
                    ...(await build(true)).comments,
                    ...(await build(false)).comments,
                ].map((comment) => {
                    return [
                        comment.path,
                        comment.line,
                        comment.body,
                        comment.anchorKind,
                    ];
                }),
                [
                    [
                        'src/thing.ts',
                        undefined,
                        '`src/untouched.ts` line 1:\n\nabout this file',
                        CommentAnchorKind.OtherFile,
                    ],
                    [
                        'src/thing.ts',
                        2,
                        '`src/untouched.ts` line 1:\n\nabout this file',
                        CommentAnchorKind.OtherFile,
                    ],
                ],
            );
        } finally {
            repos.cleanup();
        }
    });

    it('gives an empty request-changes or comment review a stand-in body, but not an approval', async () => {
        const bodies = await Promise.all(
            [
                ReviewVerdict.RequestChanges,
                ReviewVerdict.Comment,
                ReviewVerdict.Approve,
            ].map(async (verdict) => {
                return (
                    await build({
                        verdict,
                        typeMarkers: '',
                    })
                ).body;
            }),
        );

        assert.deepEquals(bodies, [
            'Requesting changes.',
            'Reviewed.',
            undefined,
        ]);
    });

    it('keeps the given body, and adds no stand-in when there are comments', async () => {
        assert.deepEquals(
            [
                (
                    await build({
                        verdict: ReviewVerdict.RequestChanges,
                        body: ' Looks risky. ',
                    })
                ).body,
                (
                    await build({
                        verdict: ReviewVerdict.RequestChanges,
                    })
                ).body,
            ],
            [
                'Looks risky.',
                undefined,
            ],
        );
    });

    it('carries an existing pending review on the same commit, taking its body', async () => {
        const submission = await build({
            capabilities: [ForgeCapability.AddPendingReviewComments],
            setUpForge(forge, headSha) {
                forge.addReview({
                    commitSha: headSha,
                    body: 'Earlier summary.',
                    comments: [
                        {
                            path: 'src/thing.ts',
                            line: 2,
                            body: 'earlier comment',
                        },
                    ],
                });
            },
        });

        assert.deepEquals(
            [
                submission.body,
                submission.pendingReview?.id,
                submission.pendingReview?.comments.map((comment) => comment.body),
            ],
            [
                'Earlier summary.',
                'review-1',
                ['earlier comment'],
            ],
        );
    });

    it('throws a conflict for a pending review the forge cannot add comments to', async () => {
        const error = await getError(
            build({
                setUpForge(forge, headSha) {
                    forge.addReview({
                        commitSha: headSha,
                    });
                },
            }),
        );

        assert.instanceOf(error, ManualReviewError);
        assert.strictEquals(error.reason, ManualReviewErrorReason.PendingReviewConflict);
    });

    it('throws a conflict for a pending review on another commit', async () => {
        const error = await getError(
            build({
                capabilities: [ForgeCapability.AddPendingReviewComments],
                setUpForge(forge) {
                    forge.addReview({
                        commitSha: 'a'.repeat(40),
                    });
                },
            }),
        );

        assert.instanceOf(error, ManualReviewError);
        assert.strictEquals(error.reason, ManualReviewErrorReason.PendingReviewConflict);
    });

    it('throws a conflict when the pending review and the given body both carry different text', async () => {
        const error = await getError(
            build({
                capabilities: [ForgeCapability.AddPendingReviewComments],
                body: 'New summary.',
                setUpForge(forge, headSha) {
                    forge.addReview({
                        commitSha: headSha,
                        body: 'Old summary.',
                    });
                },
            }),
        );

        assert.instanceOf(error, ManualReviewError);
        assert.strictEquals(error.reason, ManualReviewErrorReason.PendingReviewConflict);
    });
});
