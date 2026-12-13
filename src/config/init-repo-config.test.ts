import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {createTestRepo} from '../git/test-repo.mock.js';
import {ensurePullRequestCopy} from '../review-copies/review-copies.js';
import {initRepoConfig} from './init-repo-config.js';
import {findRepoConfigPath} from './read-raw-configs.js';

async function withRepoDir(test: (repoDir: string) => Promise<void>) {
    const repoDir = mkdtempSync(join(tmpdir(), 'manual-review-init-test-'));
    try {
        await test(repoDir);
    } finally {
        rmSync(repoDir, {
            recursive: true,
            force: true,
        });
    }
}

describe(initRepoConfig.name, () => {
    it('writes a config that discovery finds', async () => {
        await withRepoDir(async (repoDir) => {
            const configPath = await initRepoConfig({
                repoDir,
            });

            assert.deepEquals(
                {
                    configPath,
                    foundPath: await findRepoConfigPath(repoDir),
                },
                {
                    configPath: join(repoDir, 'configs', 'manual-review.config.ts'),
                    foundPath: configPath,
                },
            );
        });
    });

    it('refuses to replace a config in another format', async () => {
        await withRepoDir(async (repoDir) => {
            writeFileSync(join(repoDir, 'manual-review.config.json'), '{}');
            mkdirSync(join(repoDir, 'configs'));

            await assert.throws(
                initRepoConfig({
                    repoDir,
                }),
                {
                    matchConstructor: ManualReviewError,
                },
            );
        });
    });

    it('writes to a given path, which needs a code extension', async () => {
        await withRepoDir(async (repoDir) => {
            const configPath = await initRepoConfig({
                repoDir,
                configPath: join(repoDir, 'review.config.mjs'),
            });
            await assert.throws(
                initRepoConfig({
                    repoDir,
                    configPath: join(repoDir, 'review.config.json'),
                }),
                {
                    matchMessage: 'needs a .ts, .mts, .js, or .mjs extension',
                },
            );

            assert.strictEquals(configPath, join(repoDir, 'review.config.mjs'));
        });
    });

    it('refuses to overwrite a file at the given path', async () => {
        await withRepoDir(async (repoDir) => {
            const configPath = join(repoDir, 'review.config.ts');
            writeFileSync(configPath, '');

            await assert.throws(
                initRepoConfig({
                    repoDir,
                    configPath,
                }),
                {
                    matchMessage: `This repo already has a manual-review config: ${configPath}`,
                },
            );
        });
    });

    it('refuses inside a review copy', async () => {
        const repo = createTestRepo();
        const reviewCopiesDir = mkdtempSync(join(tmpdir(), 'manual-review-copies-'));
        try {
            repo.write({
                'a.txt': 'a\n',
            });
            repo.commitAll('base');
            const copyPath = await ensurePullRequestCopy({
                git: repo.git,
                reviewCopiesDir,
                owner: 'example',
                repoName: 'widget',
                pullRequestNumber: 7,
                prUrl: 'https://example.com/example/widget/pull/7',
            });

            await assert.throws(
                initRepoConfig({
                    repoDir: copyPath,
                }),
                {
                    matchMessage: "Run init from the repo's own checkout.",
                },
            );
        } finally {
            repo.cleanup();
            rmSync(reviewCopiesDir, {
                recursive: true,
                force: true,
            });
        }
    });
});
