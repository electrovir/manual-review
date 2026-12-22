import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {toChangedLines} from '../factories/staged-diff.mock.js';
import {runSingleRule} from '../generic/run-single-rule.mock.js';
import {runRules} from '../run-rules.js';
import {importsRule, reorderedImportsRule} from './imports.js';

const base = [
    "import {alpha} from './alpha.js';",
    "import {beta} from './beta.js';",
    '',
    'export function run() {',
    '    return alpha + beta;',
    '}',
    '',
].join('\n');

describe(importsRule.name, () => {
    it('commits import changes only when the rule is enabled', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': base,
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/a.ts': base
                    .replace("import {beta} from './beta.js';\n", '')
                    .replace('alpha + beta', 'alpha'),
            });
            const runParams = {
                alwaysReview: [],
                ownedFiles: undefined,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    {
                        name: 'test-set',
                        rules: [
                            importsRule,
                        ],
                    },
                ],
            };

            await runRules({
                configPaths: [],
                ...runParams,
                enabledOptInRules: [],
            });
            const logWhenOff = repo.log();
            await runRules({
                configPaths: [],
                ...runParams,
                enabledOptInRules: [
                    importsRule.name,
                ],
            });

            assert.deepEquals(
                {
                    logWhenOff,
                    logWhenOn: repo.log(),
                },
                {
                    logWhenOff: [
                        'base',
                    ],
                    logWhenOn: [
                        'Commit import changes',
                        'base',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('stages import-only hunks and leaves imports that arrive inside a larger added block', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': base,
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/a.ts': [
                    "import {alpha} from './alpha.js';",
                    "import {gamma} from './gamma.js';",
                    '',
                    'export function run() {',
                    '    return alpha + gamma;',
                    '}',
                    '',
                    'export function extra() {',
                    '    return 1;',
                    '}',
                    '',
                ].join('\n'),
            });

            await importsRule.run({
                git: repo.git,
                reviewBase,
                excludePathspecs: [],
            });

            assert.deepEquals(
                {
                    staged: repo.stagedFiles(),
                    stagedLines: toChangedLines(
                        repo.git.run([
                            'diff',
                            '--cached',
                        ]),
                    ),
                    unstagedLines: toChangedLines(repo.git.run(['diff'])),
                },
                {
                    staged: [
                        'src/a.ts',
                    ],
                    stagedLines: [
                        "-import {beta} from './beta.js';",
                        "+import {gamma} from './gamma.js';",
                    ],
                    unstagedLines: [
                        '-    return alpha + beta;',
                        '+    return alpha + gamma;',
                        '+}',
                        '+export function extra() {',
                        '+    return 1;',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});

describe(reorderedImportsRule.name, () => {
    it('commits a specifier that moved within its import and leaves re-spaced imports, changed imports, and reordered code', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': [
                    'import {',
                    '    alpha,',
                    '    type Beta,',
                    '    gamma,',
                    "} from './letters.js';",
                    "import {delta} from './delta.js';",
                    "import {one, two} from './numbers.js';",
                    '',
                    'export function run() {',
                    '    validate();',
                    '    save();',
                    '}',
                    '',
                ].join('\n'),
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/a.ts': [
                    'import {',
                    '    gamma,',
                    '    alpha,',
                    '    type Beta,',
                    "} from './letters.js';",
                    "import { delta } from './delta.js';",
                    "import {one, three} from './numbers.js';",
                    '',
                    'export function run() {',
                    '    save();',
                    '    validate();',
                    '}',
                    '',
                ].join('\n'),
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: reorderedImportsRule,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committedLines: toChangedLines(
                        repo.git.run([
                            'show',
                            '--format=',
                            'HEAD',
                        ]),
                    ),
                    leftLines: toChangedLines(repo.git.run(['diff'])),
                },
                {
                    log: [
                        'Commit reordered imports',
                        'base',
                    ],
                    committedLines: [
                        '+    gamma,',
                        '-    gamma,',
                    ],
                    leftLines: [
                        "-import {delta} from './delta.js';",
                        "-import {one, two} from './numbers.js';",
                        "+import { delta } from './delta.js';",
                        "+import {one, three} from './numbers.js';",
                        '-    validate();',
                        '+    validate();',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a reordered import that also moved, changed a quoted name, or has a comment', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/moved.ts': [
                    "import './setup.js';",
                    '',
                    "import {alpha, beta} from './letters.js';",
                    '',
                ].join('\n'),
                'src/quoted.ts': [
                    "import {red, blue} from './my  colors.js';",
                    "import {same} from './same.js';",
                    "import {up, down} from './directions.js'; // note, first, second",
                    '',
                ].join('\n'),
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/moved.ts': [
                    "import {beta, alpha} from './letters.js';",
                    '',
                    "import './setup.js';",
                    '',
                ].join('\n'),
                'src/quoted.ts': [
                    "import {blue, red} from './my colors.js';",
                    "import {same} from './same.js';",
                    "import {down, up} from './directions.js'; // note, second, first",
                    '',
                ].join('\n'),
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: reorderedImportsRule,
            });

            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });
});
