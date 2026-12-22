import {assert} from '@augment-vir/assert';
import {getObjectTypedEntries, type SelectFrom} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, relative} from 'node:path';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {
    getUserDirs,
    readRawInitConfig,
    readRawRulesConfig,
    readRawUserConfig,
} from './read-raw-configs.js';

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
            rawRulesConfig: await readRawRulesConfig({
                repoDir: dirs.repoDir,
                rulesConfig: undefined,
                rulesConfigPath: undefined,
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

describe(readRawRulesConfig.name, () => {
    it('returns empty configs when no file exists', async () => {
        assert.deepEquals(await readFrom({}), {
            rawRulesConfig: {},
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
                rawRulesConfig: {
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
                    rawRulesConfig: {
                        alwaysReview: [
                            'yaml',
                        ],
                    },
                    rawUserConfig: {
                        reviewCopiesDir: 'toml',
                    },
                },
                {
                    rawRulesConfig: {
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

        assert.isFunction((config.rawRulesConfig as {loadCodeOwners: unknown}).loadCodeOwners);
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
                await readRawRulesConfig({
                    repoDir: dirs.repoDir,
                    rulesConfig: {
                        alwaysReview: [
                            'given',
                        ],
                    },
                    rulesConfigPath: undefined,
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

describe(readRawInitConfig.name, () => {
    async function readInitConfig({
        files,
        ...params
    }: Readonly<
        SelectFrom<
            Parameters<typeof readRawInitConfig>[0],
            {initConfigPath: true; isMissingAllowed: true}
        > & {files: Readonly<Record<string, string>>}
    >) {
        const dirs = createDirs(files);
        try {
            const {rawInitConfig, initConfigDir} = await readRawInitConfig({
                ...params,
                repoDir: dirs.repoDir,
            });
            return {
                rawInitConfig,
                initConfigDir: relative(dirs.repoDir, initConfigDir),
            };
        } finally {
            dirs.cleanup();
        }
    }

    it('finds the default file, or reads the given one from the repo, and says what folder it is in', async () => {
        const files = {
            'repo/configs/manual-review-init.config.json': '{"setupCommand": "default"}',
            'repo/other.json': '{"setupCommand": "given"}',
        };

        assert.deepEquals(
            await Promise.all([
                readInitConfig({
                    files,
                    initConfigPath: undefined,
                }),
                readInitConfig({
                    files,
                    initConfigPath: 'other.json',
                }),
            ]),
            [
                {
                    rawInitConfig: {
                        setupCommand: 'default',
                    },
                    initConfigDir: 'configs',
                },
                {
                    rawInitConfig: {
                        setupCommand: 'given',
                    },
                    initConfigDir: '',
                },
            ],
        );
    });

    it('rejects a file that is not JSON', async () => {
        await assert.throws(
            readInitConfig({
                files: {
                    'repo/manual-review-init.config.ts': 'export default {};\n',
                },
                initConfigPath: undefined,
            }),
            {
                matchConstructor: ManualReviewError,
                matchMessage: 'must be a .json file.',
            },
        );
    });

    it('fails for a missing given file unless that is allowed', async () => {
        await assert.throws(
            readInitConfig({
                files: {},
                initConfigPath: 'missing.json',
            }),
            {
                matchMessage: 'Failed to load the init config',
            },
        );
        assert.deepEquals(
            await readInitConfig({
                files: {},
                initConfigPath: 'missing.json',
                isMissingAllowed: true,
            }),
            {
                rawInitConfig: {},
                initConfigDir: '',
            },
        );
    });
});
