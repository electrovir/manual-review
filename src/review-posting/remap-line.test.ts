import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../git/test-repo.mock.js';
import {remapLine} from './remap-line.js';

const path = 'src/thing.ts';

function remapAcross({
    before,
    after,
    line,
    afterPath = path,
}: Readonly<{
    before: string;
    after: string;
    line: number;
    afterPath?: string;
}>) {
    const repo = createTestRepo();
    try {
        repo.write({
            [path]: before,
        });
        const fromSha = repo.commitAll('before');
        repo.remove([
            path,
        ]);
        repo.write({
            [afterPath]: after,
        });
        const toSha = repo.commitAll('after');
        return remapLine({
            git: repo.git,
            fromSha,
            toSha,
            path,
            line,
        });
    } finally {
        repo.cleanup();
    }
}

const fourLines = 'one\ntwo\nthree\nfour\n';

describe(remapLine.name, () => {
    it('shifts a line down past lines inserted above it', () => {
        assert.strictEquals(
            remapAcross({
                before: fourLines,
                after: 'new a\nnew b\none\ntwo\nthree\nfour\n',
                line: 3,
            }),
            5,
        );
    });

    it('does not shift the line directly above an insertion', () => {
        assert.strictEquals(
            remapAcross({
                before: fourLines,
                after: 'one\ntwo\nnew\nthree\nfour\n',
                line: 2,
            }),
            2,
        );
    });

    it('shifts the line directly below an insertion', () => {
        assert.strictEquals(
            remapAcross({
                before: fourLines,
                after: 'one\ntwo\nnew\nthree\nfour\n',
                line: 3,
            }),
            4,
        );
    });

    it('shifts a line up past lines deleted above it', () => {
        assert.strictEquals(
            remapAcross({
                before: fourLines,
                after: 'three\nfour\n',
                line: 4,
            }),
            2,
        );
    });

    it('maps a replaced line to the start of its replacement', () => {
        assert.strictEquals(
            remapAcross({
                before: fourLines,
                after: 'one\nTWO\nTWO AGAIN\nthree\nfour\n',
                line: 2,
            }),
            2,
        );
    });

    it('returns undefined when the later commit has no such file', () => {
        assert.isUndefined(
            remapAcross({
                before: fourLines,
                after: fourLines,
                afterPath: 'src/other.ts',
                line: 1,
            }),
        );
    });
});
