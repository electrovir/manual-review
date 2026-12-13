// cspell:word reveiw
import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../git/test-repo.mock.js';
import {collectMessages, StrayEditKind} from './collect-messages.js';

const markerTriggers = [
    'pr',
    'review',
    'github',
    'gh',
];

/**
 * Runs `collectMessages` against a repo whose committed state is the PR head and whose working tree
 * holds what the reviewer typed, which is the only shape it ever sees.
 */
function collectIn({
    head,
    workingTree,
}: Readonly<{
    head: Readonly<Record<string, string>>;
    workingTree: Readonly<Record<string, string>>;
}>) {
    const repo = createTestRepo();
    try {
        repo.write(head);
        const reviewedHeadSha = repo.commitAll('pr head');
        repo.write(workingTree);
        return collectMessages({
            git: repo.git,
            reviewedHeadSha,
            markerTriggers,
        });
    } finally {
        repo.cleanup();
    }
}

function collectInOneFile({
    headContent,
    workingTreeContent,
}: Readonly<{headContent: string; workingTreeContent: string}>) {
    return collectIn({
        head: {
            'src/thing.ts': headContent,
        },
        workingTree: {
            'src/thing.ts': workingTreeContent,
        },
    });
}

function describeStrays(strayEdits: ReturnType<typeof collectMessages>['strayEdits']) {
    return strayEdits.map((stray) => `${stray.kind} ${stray.line}: ${stray.text}`);
}

describe(collectMessages.name, () => {
    it('anchors a marker appended after the last line on that last line', () => {
        const {messages} = collectInOneFile({
            headContent: 'one\ntwo\n',
            workingTreeContent: 'one\ntwo\n// pr: after the end\n',
        });

        assert.deepEquals(
            messages.map((message) => message.anchorLine),
            [2],
        );
    });

    it('finds nothing stray when the only additions are markers', () => {
        const {messages, strayEdits} = collectInOneFile({
            headContent: 'const one = 1;\nconst two = 2;\n',
            workingTreeContent: [
                '// PR comment: rename this',
                '// to something else',
                'const one = 1;',
                '// Review: and this one',
                'const two = 2;',
                '',
            ].join('\n'),
        });

        assert.deepEquals(strayEdits, []);
        assert.deepEquals(
            messages.map((message) => message.body),
            [
                'rename this\nto something else',
                'and this one',
            ],
        );
    });

    it('reports an unmarked comment as a stray edit', () => {
        const {strayEdits} = collectInOneFile({
            headContent: 'const one = 1;\n',
            workingTreeContent: '// claude: look at this later\nconst one = 1;\n',
        });

        assert.deepEquals(describeStrays(strayEdits), ['added 1: // claude: look at this later']);
    });

    it('leaves a blank line typed around a marker alone', () => {
        const {messages, strayEdits} = collectInOneFile({
            headContent: 'const one = 1;\nconst two = 2;\n',
            workingTreeContent: [
                'const one = 1;',
                '',
                '// pr comment: rename this',
                '',
                'const two = 2;',
                '',
            ].join('\n'),
        });

        assert.deepEquals(strayEdits, []);
        assert.deepEquals(
            messages.map((message) => message.body),
            ['rename this'],
        );
    });

    it('does not read a later file header as a deletion in the previous file', () => {
        const {messages, strayEdits} = collectIn({
            head: {
                'src/one.ts': 'const one = 1;\n',
                'src/two.ts': 'const two = 2;\n',
                'src/three.ts': 'const three = 3;\n',
            },
            workingTree: {
                'src/one.ts': '// pr comment: first\nconst one = 1;\n',
                'src/two.ts': '// pr comment: second\nconst two = 2;\n',
                'src/three.ts': '// pr comment: third\nconst three = 3;\n',
            },
        });

        assert.deepEquals(strayEdits, []);
        assert.deepEquals(messages.map((message) => message.body).toSorted(), [
            'first',
            'second',
            'third',
        ]);
    });

    it('leaves a blank line a marker was typed over alone', () => {
        const {messages, strayEdits} = collectInOneFile({
            headContent: 'const one = 1;\n\nconst two = 2;\n',
            workingTreeContent: 'const one = 1;\n// pr comment: rename this\nconst two = 2;\n',
        });

        assert.deepEquals(strayEdits, []);
        assert.deepEquals(
            messages.map((message) => message.body),
            ['rename this'],
        );
    });

    it('reports an edited line and a deleted line', () => {
        const {strayEdits} = collectInOneFile({
            headContent: 'const one = 1;\nconst two = 2;\n',
            workingTreeContent: 'const one = 11;\n',
        });

        assert.deepEquals(describeStrays(strayEdits), [
            'added 1: const one = 11;',
            'deleted 1: const one = 1;',
            'deleted 2: const two = 2;',
        ]);
    });

    it('keeps the blank line that holds two markers apart out of the stray list', () => {
        const {messages, strayEdits} = collectInOneFile({
            headContent: 'const one = 1;\n',
            workingTreeContent:
                '// PR comment: rename this\n\n// PR comment: and split it up\nconst one = 1;\n',
        });

        assert.deepEquals(strayEdits, []);
        assert.deepEquals(
            messages.map((message) => message.body),
            [
                'rename this',
                'and split it up',
            ],
        );
    });

    it('reads a marker typed after code and lets the reflow it caused through', () => {
        const {messages, strayEdits} = collectInOneFile({
            headContent: 'const value = one\n    ? two\n    : three;\n',
            workingTreeContent: [
                'const value = one',
                '    ? two',
                '    : // pr comment: this branch needs a spacer',
                '      three;',
                '',
            ].join('\n'),
        });

        assert.deepEquals(strayEdits, []);
        assert.deepEquals(
            messages.map((message) => message.body),
            ['this branch needs a spacer'],
        );
    });

    it('anchors a marker above reflowed code at the code it was written above', () => {
        const {messages} = collectInOneFile({
            headContent: 'const zero = 0;\nconst value = {one, two};\nconst three = 3;\n',
            workingTreeContent: [
                'const zero = 0;',
                '// PR comment: explain this',
                'const value = {',
                '    one,',
                '    two',
                '};',
                'const three = 3;',
                '',
            ].join('\n'),
        });

        assert.deepEquals(
            messages.map((message) => message.anchorLine),
            [2],
        );
    });

    it('lets a formatter re-wrap of a JSDoc block through', () => {
        const {strayEdits} = collectInOneFile({
            headContent: '/**\n * One two three\n * four five.\n */\nconst one = 1;\n',
            workingTreeContent: '/**\n * One two three four\n * five.\n */\nconst one = 1;\n',
        });

        assert.deepEquals(strayEdits, []);
    });

    it('still reports a reworded JSDoc block', () => {
        const {strayEdits} = collectInOneFile({
            headContent: '/**\n * One two three\n * four five.\n */\nconst one = 1;\n',
            workingTreeContent: '/**\n * One two three four\n * six.\n */\nconst one = 1;\n',
        });

        assert.deepEquals(
            strayEdits.map((stray) => `${stray.kind}: ${stray.text}`),
            [
                'added:  * One two three four',
                'added:  * six.',
                'deleted:  * One two three',
                'deleted:  * four five.',
            ],
        );
    });

    it('still reports a real edit in a file whose marker also caused a reflow', () => {
        const {strayEdits} = collectInOneFile({
            headContent: 'const one = 1;\nconst two = 2;\n',
            workingTreeContent: '// PR comment: rename this\nconst one = 1;\nconst two = 22;\n',
        });

        assert.deepEquals(
            strayEdits.map((stray) => `${stray.kind}: ${stray.text}`),
            [
                'added: const two = 22;',
                'deleted: const two = 2;',
            ],
        );
    });

    it('reports a mistyped marker trigger, which would otherwise post nothing', () => {
        const {messages, strayEdits} = collectInOneFile({
            headContent: 'const one = 1;\n',
            workingTreeContent: '// reveiw: rename this\nconst one = 1;\n',
        });

        assert.deepEquals(messages, []);
        assert.deepEquals(
            strayEdits.map((stray) => stray.text),
            ['// reveiw: rename this'],
        );
    });

    it('reads a marker typed into an untracked file the head has', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/thing.ts': 'const one = 1;\n',
            });
            const reviewedHeadSha = repo.commitAll('pr head');
            repo.git.run([
                'rm',
                '--quiet',
                '--cached',
                'src/thing.ts',
            ]);
            repo.write({
                'src/thing.ts': '// pr: rename this\nconst one = 1;\n',
            });

            const {messages, strayEdits} = collectMessages({
                git: repo.git,
                reviewedHeadSha,
                markerTriggers,
            });

            assert.deepEquals(strayEdits, []);
            assert.deepEquals(
                messages.map((message) => `${message.path}:${message.anchorLine} ${message.body}`),
                ['src/thing.ts:1 rename this'],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('names whether a stray edit was added or deleted', () => {
        const {strayEdits} = collectInOneFile({
            headContent: 'const one = 1;\n',
            workingTreeContent: 'const two = 2;\n',
        });

        assert.deepEquals(
            strayEdits.map((stray) => stray.kind),
            [
                StrayEditKind.Added,
                StrayEditKind.Deleted,
            ],
        );
    });

    it('reports the code of a file the head does not have as stray', () => {
        const {messages, strayEdits} = collectIn({
            head: {
                'src/other.ts': 'const other = 1;\n',
            },
            workingTree: {
                'src/new.ts': '// pr: why\nconst one = 1;\n',
            },
        });

        assert.deepEquals(
            {
                messages: messages.map((message) => message.body),
                strays: describeStrays(strayEdits),
            },
            {
                messages: [
                    'why',
                ],
                strays: [
                    'added 2: const one = 1;',
                ],
            },
        );
    });
});
