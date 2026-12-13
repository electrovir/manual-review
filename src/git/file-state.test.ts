import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {
    buildTarget,
    findIndexEntry,
    loadFileState,
    splitLines,
    type FileState,
} from './file-state.js';
import {createTestRepo} from './test-repo.mock.js';

describe(loadFileState.name, () => {
    it('returns undefined for a path that is neither tracked nor on disk', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'a\n',
            });
            repo.commitAll('base');

            assert.isUndefined(loadFileState(repo.git, 'missing.txt'));
        } finally {
            repo.cleanup();
        }
    });
});

describe(findIndexEntry.name, () => {
    it('ignores an entry that is not at merge stage 0', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'a.txt': 'a\n',
            });
            repo.commitAll('base');
            const blobHash = repo.git
                .run([
                    'rev-parse',
                    'HEAD:a.txt',
                ])
                .trim();
            repo.git.run(
                [
                    'update-index',
                    '--force-remove',
                    'a.txt',
                ],
                '',
            );
            repo.git.run(
                [
                    'update-index',
                    '--index-info',
                ],
                `100644 ${blobHash} 2\ta.txt\n`,
            );

            assert.isUndefined(findIndexEntry(repo.git, 'a.txt'));
        } finally {
            repo.cleanup();
        }
    });
});

const hunkState: FileState = {
    path: 'a.txt',
    mode: '100644',
    blobHash: undefined,
    oldLines: ['old\n'],
    newLines: ['new\n'],
    hunks: [
        {
            oldStart: 0,
            oldCount: 1,
            newStart: 0,
            newCount: 1,
        },
    ],
};

describe(splitLines.name, () => {
    it('keeps each newline and drops the empty line after a trailing one', () => {
        assert.deepEquals(
            [
                splitLines('a\nb\n'),
                splitLines('a\nb'),
            ],
            [
                [
                    'a\n',
                    'b\n',
                ],
                [
                    'a\n',
                    'b',
                ],
            ],
        );
    });
});

describe(buildTarget.name, () => {
    it('rebuilds a file with no hunks, such as a mode-only change, unchanged', () => {
        assert.deepEquals(
            buildTarget({
                state: {
                    ...hunkState,
                    hunks: [],
                },
                keepAdded: new Set(),
                dropRemoved: new Set(),
            }),
            ['old\n'],
        );
    });

    it('applies the chosen lines of a hunk', () => {
        assert.deepEquals(
            buildTarget({
                state: hunkState,
                keepAdded: new Set([0]),
                dropRemoved: new Set([0]),
            }),
            ['new\n'],
        );
    });

    it('returns undefined when a chosen line is in no hunk', () => {
        assert.isUndefined(
            buildTarget({
                state: hunkState,
                keepAdded: new Set([3]),
                dropRemoved: new Set(),
            }),
        );
    });
});
