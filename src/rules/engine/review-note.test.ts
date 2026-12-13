import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {
    addNoteAbove,
    buildReviewNote,
    buildUsesPhrase,
    countUsages,
    getDeclarationKind,
    isReviewNote,
    pluralize,
    type ReplacedAddedLines,
} from './review-note.js';

describe(buildReviewNote.name, () => {
    it('round-trips through isReviewNote at any indent', () => {
        assert.deepEquals(
            [
                buildReviewNote('Moved.', '    '),
                isReviewNote(buildReviewNote('Moved.', '    ')),
                isReviewNote('// a normal comment'),
                isReviewNote(undefined),
            ],
            [
                '    // REVIEW NOTE: Moved.\n',
                true,
                false,
                false,
            ],
        );
    });
});

describe(getDeclarationKind.name, () => {
    it('names the keyword and folds let and var into variable', () => {
        assert.deepEquals(
            [
                getDeclarationKind('export function a() {}'),
                getDeclarationKind('let b = 1;'),
                getDeclarationKind('x = 1;'),
            ],
            [
                'function',
                'variable',
                'declaration',
            ],
        );
    });
});

describe(buildUsesPhrase.name, () => {
    it('agrees with the count', () => {
        assert.deepEquals(
            [
                buildUsesPhrase(1, 'const'),
                buildUsesPhrase(3, 'function'),
            ],
            [
                '1 location uses this const.',
                '3 locations use this function.',
            ],
        );
    });
});

describe(pluralize.name, () => {
    it('adds an s unless the count is one', () => {
        assert.deepEquals(
            [
                pluralize(1, 'file'),
                pluralize(2, 'file'),
                pluralize(0, 'file'),
            ],
            [
                '1 file',
                '2 files',
                '0 files',
            ],
        );
    });
});

function createUsagesRepo() {
    const repo = createTestRepo();
    repo.write({
        'src/a.ts': [
            "import {helper} from './b.js';",
            '// helper in a comment',
            'export const x = helper() + helper();',
            'export const y = other.helper;',
            '',
        ].join('\n'),
        'src/b.ts': 'export function helper() {\n    return 1;\n}\n',
    });
    repo.commitAll('base');
    return repo;
}

describe(countUsages.name, () => {
    it('counts references outside imports, comments, declarations, and member accesses', () => {
        const repo = createUsagesRepo();
        try {
            assert.strictEquals(
                countUsages({
                    git: repo.git,
                    name: 'helper',
                }),
                2,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('limits the count to one file', () => {
        const repo = createUsagesRepo();
        try {
            assert.strictEquals(
                countUsages({
                    git: repo.git,
                    name: 'helper',
                    onlyPath: 'src/b.ts',
                }),
                0,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('counts nothing in a file that does not exist', () => {
        const repo = createUsagesRepo();
        try {
            assert.strictEquals(
                countUsages({
                    git: repo.git,
                    name: 'helper',
                    onlyPath: 'src/missing.ts',
                }),
                0,
            );
        } finally {
            repo.cleanup();
        }
    });
});

describe(addNoteAbove.name, () => {
    it('stacks a note above an existing replacement, indented like the line', () => {
        const replaceAdded: ReplacedAddedLines = new Map();
        const state = {
            path: 'src/a.ts',
            newLines: [
                'a\n',
                '    b\n',
            ],
        };
        addNoteAbove({
            replaceAdded,
            state,
            index: 1,
            text: 'First.',
        });
        addNoteAbove({
            replaceAdded,
            state,
            index: 1,
            text: 'Second.',
        });
        assert.deepEquals(replaceAdded.get('src/a.ts')?.get(1), [
            '    // REVIEW NOTE: Second.\n',
            '    // REVIEW NOTE: First.\n',
            '    b\n',
        ]);
    });
});
