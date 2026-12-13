import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {findIndexEntry} from '../git/file-state.js';
import {createTestRepo} from '../git/test-repo.mock.js';
import {collectMessages} from './collect-messages.js';
import {createMarkerLineEdits, deleteMarkerLines} from './delete-marker-lines.js';

const markerTriggers = ['pr'];

function readStaged(repo: ReturnType<typeof createTestRepo>, path: string) {
    return repo.git.run([
        'cat-file',
        'blob',
        findIndexEntry(repo.git, path)?.blobHash || '',
    ]);
}

function deleteMarkersFrom(repo: ReturnType<typeof createTestRepo>, reviewedHeadSha: string) {
    deleteMarkerLines({
        git: repo.git,
        submission: {
            markerLineEdits: createMarkerLineEdits(
                collectMessages({
                    git: repo.git,
                    reviewedHeadSha,
                    markerTriggers,
                }).messages,
            ),
        },
    });
}

describe(deleteMarkerLines.name, () => {
    it('leaves a line alone when the file shifted after the markers were collected', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/thing.ts': 'const one = 1;\n',
            });
            const reviewedHeadSha = repo.commitAll('head');
            repo.write({
                'src/thing.ts': '// pr: why one?\nconst one = 1;\n',
            });
            const markerLineEdits = createMarkerLineEdits(
                collectMessages({
                    git: repo.git,
                    reviewedHeadSha,
                    markerTriggers,
                }).messages,
            );
            repo.write({
                'src/thing.ts': 'const zero = 0;\n// pr: why one?\nconst one = 1;\n',
            });

            deleteMarkerLines({
                git: repo.git,
                submission: {
                    markerLineEdits,
                },
            });

            assert.strictEquals(
                repo.read('src/thing.ts'),
                'const zero = 0;\n// pr: why one?\nconst one = 1;\n',
            );
        } finally {
            repo.cleanup();
        }
    });

    it('removes whole-line markers and keeps the code a trailing marker followed', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/thing.ts': 'const one = 1;\nconst value = a\n    : b;\n',
            });
            const reviewedHeadSha = repo.commitAll('head');
            repo.write({
                'src/thing.ts': [
                    '// pr: first line',
                    '// second line',
                    'const one = 1;',
                    'const value = a',
                    '    : // pr: trailing',
                    '      b;',
                    '',
                ].join('\n'),
            });

            deleteMarkersFrom(repo, reviewedHeadSha);

            assert.strictEquals(
                repo.read('src/thing.ts'),
                'const one = 1;\nconst value = a\n    :\n      b;\n',
            );
        } finally {
            repo.cleanup();
        }
    });

    it('takes a staged marker out of the index by its text and leaves identical ordinary lines', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/thing.ts': '// keep me\nconst one = 1;\n',
            });
            repo.commitAll('head');
            repo.write({
                'src/thing.ts': '// pr: rename\n// keep me\nconst one = 1;\n',
            });
            repo.git.run([
                'add',
                'src/thing.ts',
            ]);
            repo.write({
                'src/thing.ts': '// pr: rename\n// keep me\nconst one = 1;\n// pr: x\n',
            });

            deleteMarkerLines({
                git: repo.git,
                submission: {
                    markerLineEdits: [
                        {
                            path: 'src/thing.ts',
                            line: 1,
                            text: '// pr: rename',
                            replacement: undefined,
                        },
                    ],
                },
            });

            assert.strictEquals(readStaged(repo, 'src/thing.ts'), '// keep me\nconst one = 1;\n');
            assert.strictEquals(
                repo.read('src/thing.ts'),
                '// keep me\nconst one = 1;\n// pr: x\n',
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves the index alone when it holds none of the marker lines', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/thing.ts': 'const one = 1;\n',
            });
            const reviewedHeadSha = repo.commitAll('head');
            const stagedBefore = findIndexEntry(repo.git, 'src/thing.ts');
            repo.write({
                'src/thing.ts': '// pr: rename\nconst one = 1;\n',
            });

            deleteMarkersFrom(repo, reviewedHeadSha);

            assert.deepEquals(findIndexEntry(repo.git, 'src/thing.ts'), stagedBefore);
            assert.strictEquals(repo.read('src/thing.ts'), 'const one = 1;\n');
        } finally {
            repo.cleanup();
        }
    });

    it('replaces a staged trailing marker with the code before it', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/thing.ts': 'const one = 1;\n',
            });
            repo.commitAll('head');
            repo.write({
                'src/thing.ts': 'const one = 1; // pr: why\n',
            });
            repo.git.run([
                'add',
                'src/thing.ts',
            ]);

            deleteMarkerLines({
                git: repo.git,
                submission: {
                    markerLineEdits: [
                        {
                            path: 'src/thing.ts',
                            line: 1,
                            text: 'const one = 1; // pr: why',
                            replacement: 'const one = 1;',
                        },
                    ],
                },
            });

            assert.strictEquals(readStaged(repo, 'src/thing.ts'), 'const one = 1;\n');
        } finally {
            repo.cleanup();
        }
    });

    it('removes markers from a file the index does not have', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'base.ts': 'const base = 1;\n',
            });
            const reviewedHeadSha = repo.commitAll('head');
            repo.write({
                'src/new.ts': '// pr: why\nconst one = 1;\n',
            });

            deleteMarkersFrom(repo, reviewedHeadSha);

            assert.strictEquals(repo.read('src/new.ts'), 'const one = 1;\n');
        } finally {
            repo.cleanup();
        }
    });
});
