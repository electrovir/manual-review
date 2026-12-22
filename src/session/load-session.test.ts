import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {openRepoRoot} from '../git/repo-git.js';
import {loadSession} from './load-session.js';

describe(loadSession.name, () => {
    it('uses the current directory without a repo directory', async () => {
        const session = await loadSession({
            rulesConfig: {},
            userConfig: {},
        });

        assert.strictEquals(session.git.repoDir, openRepoRoot(process.cwd()).repoDir);
    });
    it("uses the given review copies folder instead of the user config's", async () => {
        const session = await loadSession({
            rulesConfig: {},
            userConfig: {
                reviewCopiesDir: '/from-user-config',
            },
            reviewCopiesDir: '/from-options',
        });

        assert.strictEquals(session.userConfig.reviewCopiesDir, '/from-options');
    });
});
