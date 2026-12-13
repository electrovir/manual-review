import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../git/test-repo.mock.js';
import {readReviewNote, removeReviewNote, ReviewNote, writeReviewNote} from './review-notes.js';

describe(readReviewNote.name, () => {
    it('reads back a written note, trimmed, and nothing once it is removed or empty', async () => {
        const repo = createTestRepo();
        try {
            const params = {
                git: repo.git,
                note: ReviewNote.ReviewedHead,
                headBranch: 'feature/nested',
            };
            const missing = await readReviewNote(params);
            await writeReviewNote({
                ...params,
                value: 'abc123',
            });
            const written = await readReviewNote(params);
            await writeReviewNote({
                ...params,
                value: '',
            });
            const empty = await readReviewNote(params);
            await writeReviewNote({
                ...params,
                value: 'abc123',
            });
            await removeReviewNote(params);

            assert.deepEquals(
                {
                    missing,
                    written,
                    empty,
                    removed: await readReviewNote(params),
                },
                {
                    missing: undefined,
                    written: 'abc123',
                    empty: undefined,
                    removed: undefined,
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});
