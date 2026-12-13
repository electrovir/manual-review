import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {runSingleRule} from '../generic/run-single-rule.mock.js';
import {packageBumpsRule} from './package-bumps.js';

describe(packageBumpsRule.name, () => {
    it('commits version bumps of any size and the lock file, leaving new deps and downgrades', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'packages/a/package.json': `{
    "dependencies": {
        "@example/api": "^2.3.1",
        "left-pad": "~1.2.0",
        "big-lib": "^3.9.9",
        "down-lib": "^2.0.0",
        "loosened": "~5.0.0"
    }
}
`,
                'package-lock.json': '{"lockfileVersion": 3, "packages": {}}\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'packages/a/package.json': `{
    "dependencies": {
        "@example/rate-limit": "^10.3.0",
        "@example/api": "^2.3.2",
        "left-pad": "~1.3.0",
        "big-lib": "^4.0.0",
        "down-lib": "^1.9.0",
        "loosened": "^5.0.0"
    }
}
`,
                'package-lock.json': '{"lockfileVersion": 3, "packages": {"node_modules/x": {}}}\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: packageBumpsRule,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committedFiles: repo.git
                        .runNulSeparated([
                            'show',
                            '--name-only',
                            '--format=',
                            '-z',
                            'HEAD',
                        ])
                        .toSorted(),
                    committedPackageJson: repo
                        .commitLines('HEAD', 'packages/a/package.json')
                        .added.map((line) => line.trim()),
                    remainingPackageJson: repo.git
                        .run([
                            'diff',
                            '-U0',
                            '--',
                            'packages/a/package.json',
                        ])
                        .split('\n')
                        .filter((line) => /^[-+] /.test(line))
                        .map((line) => line.slice(0, 1) + line.slice(1).trim()),
                    lockFileChangesLeft: repo.git.run([
                        'diff',
                        '--name-only',
                        '--',
                        'package-lock.json',
                    ]),
                },
                {
                    log: [
                        'Commit package version bumps',
                        'base',
                    ],
                    committedFiles: [
                        'package-lock.json',
                        'packages/a/package.json',
                    ],
                    committedPackageJson: [
                        '"@example/api": "^2.3.2",',
                        '"left-pad": "~1.3.0",',
                        '"big-lib": "^4.0.0",',
                    ],
                    remainingPackageJson: [
                        '-"down-lib": "^2.0.0",',
                        '-"loosened": "~5.0.0"',
                        '+"@example/rate-limit": "^10.3.0",',
                        '+"down-lib": "^1.9.0",',
                        '+"loosened": "^5.0.0"',
                    ],
                    lockFileChangesLeft: '',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves the lock file alone when no bump qualifies', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'package.json':
                    '{\n    "name": "old-name",\n    "dependencies": {\n        "big-lib": "^3.9.9"\n    }\n}\n',
                'package-lock.json': '{}\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'package.json':
                    '{\n    "name": "new-name",\n    "dependencies": {\n        "big-lib": "^3.9.9",\n        "new-lib": "^1.0.0"\n    }\n}\n',
                'package-lock.json': '{"changed": true}\n',
            });

            const result = await runSingleRule({
                repo,
                reviewBase,
                rule: packageBumpsRule,
            });

            assert.deepEquals(
                {
                    ruleCommits: result.ruleCommits,
                    log: repo.log(),
                },
                {
                    ruleCommits: [],
                    log: [
                        'base',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('pairs a bump with the same dependency in its own section and ignores the package version', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'package.json':
                    '{\n    "version": "1.0.0",\n    "devDependencies": {\n        "foo": "^1.0.0"\n    },\n    "peerDependencies": {\n        "foo": "^1.0.0"\n    }\n}\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'package.json':
                    '{\n    "version": "1.0.1",\n    "devDependencies": {\n        "foo": "^1.1.0"\n    },\n    "peerDependencies": {\n        "foo": "^2.0.0"\n    }\n}\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: packageBumpsRule,
            });

            assert.deepEquals(
                {
                    committed: repo
                        .commitLines('HEAD', 'package.json')
                        .added.map((line) => line.trim()),
                    remaining: repo.git
                        .run([
                            'diff',
                            '-U0',
                            '--',
                            'package.json',
                        ])
                        .split('\n')
                        .filter((line) => /^[-+] /.test(line))
                        .map((line) => line.slice(0, 1) + line.slice(1).trim()),
                },
                {
                    committed: [
                        '"foo": "^1.1.0"',
                        '"foo": "^2.0.0"',
                    ],
                    remaining: [
                        '-"version": "1.0.0",',
                        '+"version": "1.0.1",',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});
