// cspell:word prcomment
import {assert} from '@augment-vir/assert';
import {createArray, selectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../git/test-repo.mock.js';
import {createMarkerMatcher, readMarkerBlocks} from './markers.js';
import {findUnpostedMarkers} from './unposted-markers.js';

const markerTriggers = [
    'pr',
    'review',
    'github',
    'gh',
];

const matcher = createMarkerMatcher(markerTriggers);

function readBodies(lines: ReadonlyArray<string>) {
    return readMarkerBlocks({
        matcher,
        content: lines,
        addedLines: lines.map((line, index) => index + 1),
    }).map((block) => block.body);
}

describe(createMarkerMatcher.name, () => {
    it('reads the same message however the two words are joined', () => {
        assert.deepEquals(
            [
                '// PR comment: rename this',
                '// pr-comment: rename this',
                '// pr_comment: rename this',
                '// PR-COMMENT rename this',
                '// pr: rename this',
                '/* Review note: rename this */',
                ' * gh-comment: rename this',
            ].map((line) => matcher.matchMarker(line)?.body),
            createArray(7, () => 'rename this'),
        );
    });

    it('needs no whitespace between the keyword and the body', () => {
        assert.deepEquals(matcher.matchMarker('// pr:rename this'), {
            body: 'rename this',
            codeBefore: '',
        });
    });

    it('leaves prose that merely starts with a keyword alone, glued words included', () => {
        assert.deepEquals(
            [
                '// prefix: use this one',
                '// previous work here',
                '// prcomment: no separator',
                '// reviewed by someone else',
            ].map((line) => matcher.matchMarker(line)),
            [
                undefined,
                undefined,
                undefined,
                undefined,
            ],
        );
    });

    it('counts a marker typed after code and keeps the code', () => {
        assert.deepEquals(matcher.matchMarker('    : // pr comment: this branch needs a spacer'), {
            body: 'this branch needs a spacer',
            codeBefore: '    :',
        });
    });

    it('finds a trailing marker past a comment opener inside a string', () => {
        assert.deepEquals(matcher.matchMarker("const url = 'http://x'; // pr: why http"), {
            body: 'why http',
            codeBefore: "const url = 'http://x';",
        });
    });

    it('uses the configured triggers, escaped', () => {
        const custom = createMarkerMatcher([
            'fix.me',
            'c++',
        ]);

        assert.deepEquals(
            [
                '// fix.me: later',
                '// fixXme: later',
                '// c++ note: later',
                '// pr: not a trigger here',
            ].map((line) => custom.matchMarker(line)?.body),
            [
                'later',
                undefined,
                'later',
                undefined,
            ],
        );
    });

    it('keeps the code before a trailing marker that has no body', () => {
        assert.deepEquals(matcher.matchMarker('const one = 1; // pr:'), {
            body: '',
            codeBefore: 'const one = 1;',
        });
    });

    it('matches nothing without triggers', () => {
        assert.isUndefined(createMarkerMatcher([]).matchMarker('// pr: anything'));
    });
});

describe(readMarkerBlocks.name, () => {
    it('joins the comment lines after a marker into one message', () => {
        assert.deepEquals(
            readBodies([
                '// PR comment: rename this',
                '// to something else',
                'const one = 1;',
                '// Review: and this one',
            ]),
            [
                'rename this\nto something else',
                'and this one',
            ],
        );
    });

    it('takes the closing line of a block comment into the block without adding text', () => {
        const lines = [
            '/**',
            ' * pr: foo',
            ' * bar',
            ' */',
        ];

        assert.deepEquals(
            readMarkerBlocks({
                matcher,
                content: lines,
                addedLines: [
                    2,
                    3,
                    4,
                ],
            }).map((block) => {
                return selectFrom(block, {
                    body: true,
                    lines: true,
                });
            }),
            [
                {
                    body: 'foo\nbar',
                    lines: [
                        {
                            lineNumber: 2,
                            text: ' * pr: foo',
                        },
                        {
                            lineNumber: 3,
                            text: ' * bar',
                        },
                        {
                            lineNumber: 4,
                            text: ' */',
                        },
                    ],
                },
            ],
        );
    });

    it('ignores added lines past the end of the content', () => {
        assert.deepEquals(
            readMarkerBlocks({
                matcher,
                content: [],
                addedLines: [1],
            }),
            [],
        );
    });

    it('does not count a marker with no body', () => {
        assert.deepEquals(
            readBodies([
                '// pr:',
                'const one = 1;',
            ]),
            [],
        );
    });

    it('takes the body from the comment lines under an empty marker line', () => {
        assert.deepEquals(
            readBodies([
                '// pr comment:',
                '// the actual text',
            ]),
            ['the actual text'],
        );
    });

    it('stops a block at a new block comment or the next marker', () => {
        assert.deepEquals(
            readBodies([
                '// pr: first',
                '// pr: second',
                '/* unrelated */',
            ]),
            [
                'first',
                'second',
            ],
        );
    });
});

describe(findUnpostedMarkers.name, () => {
    function findIn({
        head,
        workingTree,
    }: Readonly<{
        head: Record<string, string>;
        workingTree: Record<string, string>;
    }>) {
        const repo = createTestRepo();
        try {
            repo.write(head);
            const reviewedHead = repo.commitAll('pr head');
            repo.write(workingTree);
            return findUnpostedMarkers({
                git: repo.git,
                reviewedHead,
                markerTriggers,
            });
        } finally {
            repo.cleanup();
        }
    }

    it('finds markers the reviewer added to a tracked file and ignores the head own comments', () => {
        assert.deepEquals(
            findIn({
                head: {
                    'a.ts': '// pr: the author wrote this\nconst one = 1;\n',
                },
                workingTree: {
                    'a.ts': '// pr: the author wrote this\nconst one = 1;\n// review: mine\n',
                },
            }),
            [
                {
                    path: 'a.ts',
                    line: 3,
                },
            ],
        );
    });

    it('scans untracked files, both ones the head has and brand new ones', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'added.ts': 'const added = 1;\n',
                'other.ts': 'const other = 1;\n',
            });
            const reviewedHead = repo.commitAll('pr head');
            repo.git.run([
                'rm',
                '--quiet',
                '--cached',
                'added.ts',
            ]);
            repo.write({
                'added.ts': 'const added = 1;\n// pr: in an untracked file the head has\n',
                'fresh.ts': '// gh: in a file the head lacks\n',
            });

            assert.deepEquals(
                findUnpostedMarkers({
                    git: repo.git,
                    reviewedHead,
                    markerTriggers,
                }),
                [
                    {
                        path: 'added.ts',
                        line: 2,
                    },
                    {
                        path: 'fresh.ts',
                        line: 1,
                    },
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('counts a marker whose body starts with a word like claude, ai, or response', () => {
        assert.isLengthExactly(
            findIn({
                head: {
                    'a.ts': 'const one = 1;\n',
                },
                workingTree: {
                    'a.ts': 'const one = 1;\n// pr: claude suggested this\n// pr: ai-written?\n// pr: response is wrong\n',
                },
            }),
            3,
        );
    });

    it('counts a marker typed after code and ignores an empty marker', () => {
        assert.deepEquals(
            findIn({
                head: {
                    'a.ts': 'const one = 1;\nconst two = 2;\n',
                },
                workingTree: {
                    'a.ts': 'const one = 1; // pr: why one\nconst two = 2;\n// pr:\n',
                },
            }),
            [
                {
                    path: 'a.ts',
                    line: 1,
                },
            ],
        );
    });
});
