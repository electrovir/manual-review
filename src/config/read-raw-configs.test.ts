import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {getUserDirs, readRawRepoConfig, readRawUserConfig} from './read-raw-configs.js';

function createDirs(files: Readonly<Record<string, string>>) {
    const rootDir = mkdtempSync(join(tmpdir(), 'manual-review-config-test-'));
    getObjectTypedEntries(files).forEach(
        ([
            path,
            contents,
        ]) => {
            mkdirSync(dirname(join(rootDir, path)), {
                recursive: true,
            });
            writeFileSync(join(rootDir, path), contents);
        },
    );
    return {
        repoDir: join(rootDir, 'repo'),
        userDirs: getUserDirs({
            env: {
                XDG_CONFIG_HOME: join(rootDir, 'config'),
            },
            homeDir: join(rootDir, 'home'),
        }),
        cleanup() {
            rmSync(rootDir, {
                recursive: true,
                force: true,
            });
        },
    };
}

async function readFrom(files: Readonly<Record<string, string>>) {
    const dirs = createDirs(files);
    try {
        return {
            rawRepoConfig: await readRawRepoConfig({
                repoDir: dirs.repoDir,
                repoConfig: undefined,
                repoConfigPath: undefined,
            }),
            rawUserConfig: await readRawUserConfig({
                userDirs: dirs.userDirs,
                userConfig: undefined,
                userConfigPath: undefined,
            }),
        };
    } finally {
        dirs.cleanup();
    }
}

describe(getUserDirs.name, () => {
    it('falls back to the XDG defaults for unset or empty variables', () => {
        assert.deepEquals(
            getUserDirs({
                env: {
                    XDG_CONFIG_HOME: '',
                },
                homeDir: '/home/someone',
            }),
            {
                configDir: '/home/someone/.config/manual-review',
                stateDir: '/home/someone/.local/state/manual-review',
            },
        );
    });
});

describe(readRawRepoConfig.name, () => {
    it('returns empty configs when no file exists', async () => {
        assert.deepEquals(await readFrom({}), {
            rawRepoConfig: {},
            rawUserConfig: {},
        });
    });

    it('prefers configs/ over the repo root', async () => {
        assert.deepEquals(
            await readFrom({
                'repo/configs/manual-review.config.json': '{"alwaysReview": ["from-configs"]}',
                'repo/manual-review.config.json': '{"alwaysReview": ["from-root"]}',
            }),
            {
                rawRepoConfig: {
                    alwaysReview: [
                        'from-configs',
                    ],
                },
                rawUserConfig: {},
            },
        );
    });

    it('reads each supported format', async () => {
        assert.deepEquals(
            await Promise.all([
                readFrom({
                    'repo/manual-review.config.yaml': 'alwaysReview:\n    - yaml\n',
                    'config/manual-review/config.toml': 'reviewCopiesDir = "toml"\n',
                }),
                readFrom({
                    'repo/package.json': '{"type": "module"}',
                    'repo/manual-review.config.ts':
                        "export default {alwaysReview: ['ts']} satisfies Record<string, string[]>;\n",
                    'config/manual-review/config.json': '{"reviewCopiesDir": "json"}',
                }),
            ]),
            [
                {
                    rawRepoConfig: {
                        alwaysReview: [
                            'yaml',
                        ],
                    },
                    rawUserConfig: {
                        reviewCopiesDir: 'toml',
                    },
                },
                {
                    rawRepoConfig: {
                        alwaysReview: [
                            'ts',
                        ],
                    },
                    rawUserConfig: {
                        reviewCopiesDir: 'json',
                    },
                },
            ],
        );
    });

    it('reads a config with a code owner loader', async () => {
        const config = await readFrom({
            'repo/package.json': '{"type": "module"}',
            'repo/manual-review.config.ts': 'export default {loadCodeOwners: () => ({})};\n',
        });

        assert.isFunction((config.rawRepoConfig as {loadCodeOwners: unknown}).loadCodeOwners);
    });

    it('rejects two config files in one directory', async () => {
        await assert.throws(
            readFrom({
                'repo/manual-review.config.json': '{}',
                'repo/manual-review.config.yaml': '{}',
            }),
            {
                matchConstructor: ManualReviewError,
            },
        );
    });

    it('uses a given config object without reading files', async () => {
        const dirs = createDirs({
            'repo/manual-review.config.json': 'not json',
        });
        try {
            assert.deepEquals(
                await readRawRepoConfig({
                    repoDir: dirs.repoDir,
                    repoConfig: {
                        alwaysReview: [
                            'given',
                        ],
                    },
                    repoConfigPath: undefined,
                }),
                {
                    alwaysReview: [
                        'given',
                    ],
                },
            );
        } finally {
            dirs.cleanup();
        }
    });
});
