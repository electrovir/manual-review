import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ForgeAuthError, ForgeType} from 'forge-adapter';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {createTestRepo} from '../git/test-repo.mock.js';
import {createReviewSession, pointOriginAtForge} from '../review-actions/review-session.mock.js';
import {fakeForgeUser} from '../review-posting/fake-forge.mock.js';
import {connectForge} from './connect-forge.js';

describe(connectForge.name, () => {
    it('binds a given forge to the repo and fetches the current user', async () => {
        const review = createReviewSession({
            baseFiles: {},
            headFiles: {},
        });
        try {
            pointOriginAtForge(review);
            const connection = await connectForge({
                repoDir: review.work.dir,
                forge: review.forge,
                loadConfigForgeType() {
                    return Promise.resolve(undefined);
                },
            });

            assert.deepEquals(
                {
                    forge: connection.forge === review.forge,
                    currentUser: connection.currentUser,
                },
                {
                    forge: true,
                    currentUser: fakeForgeUser,
                },
            );
        } finally {
            review.cleanup();
        }
    });

    it('asks for a forge type when the host is unknown', async () => {
        const repo = createTestRepo();
        try {
            repo.git.run([
                'remote',
                'add',
                'origin',
                'ssh://unknown.example.test/owner/repo.git',
            ]);

            await assert.throws(
                connectForge({
                    repoDir: repo.dir,
                    forge: undefined,
                    loadConfigForgeType() {
                        return Promise.resolve(undefined);
                    },
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: "Set 'forge' in the rules config.",
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('borrows the forge CLI login, which fails without one for the host', async () => {
        const repo = createTestRepo();
        try {
            repo.git.run([
                'remote',
                'add',
                'origin',
                'ssh://unknown.example.test/owner/repo.git',
            ]);

            await assert.throws(
                connectForge({
                    repoDir: repo.dir,
                    forge: undefined,
                    loadConfigForgeType() {
                        return Promise.resolve(ForgeType.Github);
                    },
                }),
                {
                    matchConstructor: ForgeAuthError,
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});
