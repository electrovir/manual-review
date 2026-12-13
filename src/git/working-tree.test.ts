import {assert} from '@augment-vir/assert';
import {createArray, typedObjectFromEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {createTestRepo} from './test-repo.mock.js';
import {assertWorkingTreeMatches} from './working-tree.js';

/** A repo whose HEAD is the base, with the PR head's code (a change and a new file) unstaged. */
function createUnstagedReview() {
    const repo = createTestRepo();
    repo.write({
        'a.txt': 'a\n',
    });
    repo.commitAll('base');
    repo.write({
        'a.txt': 'a changed\n',
        'new.txt': 'new\n',
    });
    repo.commitAll('head');
    const headSha = repo.git.headSha();
    repo.git.run([
        'reset',
        '--quiet',
        'HEAD~1',
    ]);
    return {
        repo,
        headSha,
    };
}

describe(assertWorkingTreeMatches.name, () => {
    it('passes when commits plus the working tree, untracked files included, are the head', async () => {
        const {repo, headSha} = createUnstagedReview();
        try {
            await assertWorkingTreeMatches({
                git: repo.git,
                expected: headSha,
            });
            assert.deepEquals(repo.statusShort(), [
                ' M a.txt',
                '?? new.txt',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('throws for a changed file, a missing file, or leftover staged changes', async () => {
        const {repo, headSha} = createUnstagedReview();
        try {
            repo.write({
                'a.txt': 'edited by a rule\n',
            });
            await assert.throws(
                assertWorkingTreeMatches({
                    git: repo.git,
                    expected: headSha,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'a.txt',
                },
            );

            repo.write({
                'a.txt': 'a changed\n',
            });
            repo.remove([
                'new.txt',
            ]);
            await assert.throws(
                assertWorkingTreeMatches({
                    git: repo.git,
                    expected: headSha,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'new.txt',
                },
            );

            repo.write({
                'new.txt': 'new\n',
            });
            repo.git.run([
                'add',
                'a.txt',
            ]);
            await assert.throws(
                assertWorkingTreeMatches({
                    git: repo.git,
                    expected: headSha,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'still staged',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('summarizes mismatched files past the listing limit', async () => {
        const {repo, headSha} = createUnstagedReview();
        try {
            repo.write(
                typedObjectFromEntries(
                    createArray(25, (index) => {
                        return [
                            `extra-${index}.txt`,
                            'extra\n',
                        ] as const;
                    }),
                ),
            );
            await assert.throws(
                assertWorkingTreeMatches({
                    git: repo.git,
                    expected: headSha,
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'and 5 more',
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});
