// cspell:words valueonly

import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {createTestRepo} from '../git/test-repo.mock.js';
import {createWholeFileRule} from './factories/create-whole-file-rule.js';
import {defaultGenericRules} from './generic/default-generic-rules.js';
import {RulePhase, type Rule, type RuleSet} from './rule-shapes.js';
import {runRules} from './run-rules.js';

const baseParams = {
    configPaths: [],
    alwaysReview: [],
    enabledOptInRules: [],
    ownedFiles: undefined,
} as const;

function createRepoWithBase() {
    const repo = createTestRepo();
    repo.write({
        'src/app.ts': 'export const app = 1;\n',
        'src/app.test.ts': 'app test\n',
        'README.md': 'readme\n',
    });
    const reviewBase = repo.commitAll('base');
    return {
        repo,
        reviewBase,
    };
}

function toRuleSet(rules: Rule[]): RuleSet {
    return {
        name: 'test-set',
        rules,
    };
}

/** A rule that makes an empty commit named after itself whenever `shouldCommit` says so. */
function createEmptyCommitRule({
    name,
    shouldCommit,
}: Readonly<{name: string; shouldCommit: (lastSubject: string) => boolean}>): Rule {
    return {
        name,
        phase: RulePhase.Cleanup,
        run({git}) {
            const lastSubject = git
                .run([
                    'log',
                    '-1',
                    '--format=%s',
                ])
                .trim();
            if (shouldCommit(lastSubject)) {
                git.run([
                    'commit',
                    '--quiet',
                    '--allow-empty',
                    '--no-verify',
                    '-m',
                    name,
                ]);
            }
        },
    };
}

describe(runRules.name, () => {
    it('commits test files with the reviewed trailer and leaves the rest', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
                'src/app.test.ts': 'app test 2\n',
                'src/new.spec.ts': 'new spec\n',
                'src/app.test.ts-screenshots/shot.png': 'a\0b',
            });

            const result = await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    defaultGenericRules,
                ],
            });

            assert.deepEquals(
                {
                    ruleNames: result.ruleCommits.map((ruleCommit) => ruleCommit.ruleName),
                    isFullStageUndone: result.isFullStageUndone,
                    log: repo.log(),
                    status: repo.statusShort(),
                    trailer: repo.git
                        .run([
                            'log',
                            '-1',
                            '--format=%(trailers:key=Reviewed,valueonly)',
                            'HEAD',
                        ])
                        .trim(),
                },
                {
                    ruleNames: [
                        'generic/test-files',
                    ],
                    isFullStageUndone: false,
                    log: [
                        'Commit all tests',
                        'base',
                    ],
                    status: [
                        ' M src/app.ts',
                        '?? src/app.test.ts-screenshots/shot.png',
                    ],
                    trailer: 'true',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits brand-new text files empty and leaves binaries untracked', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
                'src/added.ts': 'export const added = 1;\n',
                'image.bin': 'a\0b',
            });

            const result = await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [],
            });

            assert.deepEquals(
                {
                    ruleNames: result.ruleCommits.map((ruleCommit) => ruleCommit.ruleName),
                    status: repo.statusShort(),
                    committedAdded: repo.git
                        .run([
                            'show',
                            'HEAD:src/added.ts',
                        ])
                        .trim(),
                },
                {
                    ruleNames: [
                        'core/new-files-empty',
                    ],
                    status: [
                        ' M src/added.ts',
                        ' M src/app.ts',
                        '?? image.bin',
                    ],
                    committedAdded: '',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('undoes every commit when the rules leave nothing to review', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.test.ts': 'app test 2\n',
            });

            const result = await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    defaultGenericRules,
                ],
            });

            assert.deepEquals(
                {
                    result,
                    head: repo.git.headSha(),
                    status: repo.statusShort(),
                },
                {
                    result: {
                        ruleCommits: [],
                        isFullStageUndone: true,
                        ruleNotes: [],
                    },
                    head: reviewBase,
                    status: [
                        ' M src/app.test.ts',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('keeps unowned files committed when the rules leave none of the owned files to review', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.test.ts': 'app test 2\n',
                'README.md': 'readme 2\n',
            });

            const result = await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    defaultGenericRules,
                ],
                ownedFiles: [
                    'src/app.test.ts',
                ],
            });

            assert.deepEquals(
                {
                    ruleNames: result.ruleCommits.map((ruleCommit) => ruleCommit.ruleName),
                    isFullStageUndone: result.isFullStageUndone,
                    log: repo.log(),
                    status: repo.statusShort(),
                },
                {
                    ruleNames: [
                        'core/unowned-files',
                    ],
                    isFullStageUndone: true,
                    log: [
                        'Commit files owned by others',
                        'base',
                    ],
                    status: [
                        ' M src/app.test.ts',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('undoes every commit when none of the changes are in the owned files', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'README.md': 'readme 2\n',
            });

            const result = await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [],
                ownedFiles: [
                    'src/app.ts',
                ],
            });

            assert.deepEquals(
                {
                    result,
                    head: repo.git.headSha(),
                    status: repo.statusShort(),
                },
                {
                    result: {
                        ruleCommits: [],
                        isFullStageUndone: true,
                        ruleNotes: [],
                    },
                    head: reviewBase,
                    status: [
                        ' M README.md',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits files the reviewer does not own first', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
                'README.md': 'readme 2\n',
            });

            const result = await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [],
                ownedFiles: [
                    'src/app.ts',
                ],
            });

            assert.deepEquals(
                {
                    ruleNames: result.ruleCommits.map((ruleCommit) => ruleCommit.ruleName),
                    log: repo.log(),
                    status: repo.statusShort(),
                },
                {
                    ruleNames: [
                        'core/unowned-files',
                    ],
                    log: [
                        'Commit files owned by others',
                        'base',
                    ],
                    status: [
                        ' M src/app.ts',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('runs phases in order and skips opt-in rules that are not enabled', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
                'README.md': 'readme 2\n',
            });
            const runOrder: string[] = [];
            function createRecordingRule(name: string, phase: RulePhase, isOptIn = false): Rule {
                return {
                    name,
                    phase,
                    isOptIn,
                    run() {
                        runOrder.push(name);
                    },
                };
            }

            await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    toRuleSet([
                        createRecordingRule('final', RulePhase.Final),
                        createRecordingRule('cleanup', RulePhase.Cleanup),
                        createRecordingRule('opt-in', RulePhase.WholeFiles, true),
                        createRecordingRule('whole', RulePhase.WholeFiles),
                        createRecordingRule('partial', RulePhase.PartialFiles),
                    ]),
                ],
            });

            assert.deepEquals(runOrder, [
                'whole',
                'partial',
                'cleanup',
                'final',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('repeats passes while a rule keeps committing', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
                'README.md': 'readme 2\n',
            });
            const runOrder: string[] = [];

            await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    toRuleSet([
                        {
                            name: 'counter',
                            phase: RulePhase.WholeFiles,
                            run() {
                                runOrder.push('counter');
                            },
                        },
                        createWholeFileRule({
                            name: 'readme',
                            commitMessage: 'Commit readme',
                            pathspecs: [
                                'README.md',
                            ],
                        }),
                    ]),
                ],
            });

            /** Pass 1 commits the readme, so pass 2 runs; pass 2 commits nothing. */
            assert.deepEquals(runOrder, [
                'counter',
                'counter',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('names the rule and its set when a rule throws', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
            });

            await assert.throws(
                runRules({
                    ...baseParams,
                    git: repo.git,
                    reviewBase,
                    ruleSets: [
                        toRuleSet([
                            {
                                name: 'broken',
                                phase: RulePhase.Cleanup,
                                run() {
                                    throw new Error('oops');
                                },
                            },
                        ]),
                    ],
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: "Rule 'broken' from rule set 'test-set' failed: oops",
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('fails when one rule never stops committing', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
            });

            await assert.throws(
                runRules({
                    ...baseParams,
                    git: repo.git,
                    reviewBase,
                    ruleSets: [
                        toRuleSet([
                            createEmptyCommitRule({
                                name: 'endless',
                                shouldCommit() {
                                    return true;
                                },
                            }),
                        ]),
                    ],
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage:
                        "Rule 'endless' from rule set 'test-set' was still committing after 25 runs in a row.",
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('fails when rules keep undoing each other across passes', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
            });

            await assert.throws(
                runRules({
                    ...baseParams,
                    git: repo.git,
                    reviewBase,
                    ruleSets: [
                        toRuleSet([
                            createEmptyCommitRule({
                                name: 'ping',
                                shouldCommit(lastSubject) {
                                    return lastSubject !== 'ping';
                                },
                            }),
                            createEmptyCommitRule({
                                name: 'pong',
                                shouldCommit(lastSubject) {
                                    return lastSubject === 'ping';
                                },
                            }),
                        ]),
                    ],
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage:
                        "The rules were still committing after 25 passes over all of them. The last pass's commits came from: ping, pong.",
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('rejects a self-committing rule that leaves changes staged', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
            });

            await assert.throws(
                runRules({
                    ...baseParams,
                    git: repo.git,
                    reviewBase,
                    ruleSets: [
                        toRuleSet([
                            {
                                name: 'stager',
                                phase: RulePhase.Cleanup,
                                run({git}) {
                                    git.run([
                                        'add',
                                        'src/app.ts',
                                    ]);
                                },
                            },
                        ]),
                    ],
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage:
                        "Rule 'stager' from rule set 'test-set' has no commitMessage but left changes staged.",
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('rejects a rule that adds the reviewed trailer without a commitMessage', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
            });

            await assert.throws(
                runRules({
                    ...baseParams,
                    git: repo.git,
                    reviewBase,
                    ruleSets: [
                        toRuleSet([
                            {
                                name: 'trailer-only',
                                phase: RulePhase.Cleanup,
                                addsReviewedTrailer: true,
                                run() {},
                            },
                        ]),
                    ],
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage:
                        "Rule 'trailer-only' from rule set 'test-set' sets addsReviewedTrailer but has no commitMessage to add it to.",
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('keeps a new file that matches alwaysReview untracked', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
                'src/added.ts': 'export const added = 1;\n',
            });

            const result = await runRules({
                ...baseParams,
                alwaysReview: [
                    'src/added.ts',
                ],
                git: repo.git,
                reviewBase,
                ruleSets: [],
            });

            assert.deepEquals(
                {
                    ruleCommits: result.ruleCommits,
                    status: repo.statusShort(),
                },
                {
                    ruleCommits: [],
                    status: [
                        ' M src/app.ts',
                        '?? src/added.ts',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves init configs and configs at other paths up for review', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'configs/manual-review-init.config.json': '{"setupCommand": "true"}\n',
                'tools/review.ts': 'export default {};\n',
                'src/app.ts': 'export const app = 2;\n',
            });

            await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                configPaths: [
                    'tools/review.ts',
                    '/outside/the/repo.ts',
                ],
                ruleSets: [
                    toRuleSet([
                        createWholeFileRule({
                            name: 'test/everything',
                            commitMessage: 'Commit everything',
                            pathspecs: [
                                '*',
                            ],
                        }),
                    ]),
                ],
            });

            assert.deepEquals(repo.statusShort(), [
                ' M configs/manual-review-init.config.json',
                ' M tools/review.ts',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves every rules config change up for review, even for a rule that commits everything', async () => {
        const {repo} = createRepoWithBase();
        try {
            repo.write({
                'manual-review.config.ts': 'export default {};\n',
            });
            const reviewBase = repo.commitAll('add config');
            repo.remove([
                'manual-review.config.ts',
            ]);
            repo.write({
                'configs/manual-review.config.ts': 'export default {alwaysReview: []};\n',
                'src/app.ts': 'export const app = 2;\n',
            });

            await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    toRuleSet([
                        createWholeFileRule({
                            name: 'test/everything',
                            commitMessage: 'Commit everything',
                            pathspecs: [
                                '*',
                            ],
                        }),
                    ]),
                ],
                ownedFiles: [
                    'src/app.ts',
                ],
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    status: repo.statusShort(),
                    newConfig: repo.read('configs/manual-review.config.ts'),
                },
                {
                    log: [
                        'Create new files empty',
                        'Put the config files back up for review',
                        'Commit everything',
                        'Commit files owned by others',
                        'add config',
                        'base',
                    ],
                    status: [
                        ' M configs/manual-review.config.ts',
                        ' D manual-review.config.ts',
                    ],
                    newConfig: 'export default {alwaysReview: []};\n',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits an unowned file whose name has glob characters without its neighbors', async () => {
        const {repo} = createRepoWithBase();
        try {
            repo.write({
                'src/i.ts': 'owned\n',
            });
            const reviewBase = repo.commitAll('add owned file');
            repo.write({
                'src/i.ts': 'owned 2\n',
                'src/[id].ts': 'unowned\n',
            });

            await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [],
                ownedFiles: [
                    'src/i.ts',
                ],
            });

            assert.deepEquals(repo.statusShort(), [
                ' M src/i.ts',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('rejects a repo that starts with staged changes', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
            });
            repo.git.run([
                'add',
                'src/app.ts',
            ]);

            await assert.throws(
                runRules({
                    ...baseParams,
                    git: repo.git,
                    reviewBase,
                    ruleSets: [],
                }),
                {
                    matchConstructor: ManualReviewError,
                    matchMessage: 'The index has staged changes.',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it("reports each rule's notes from its last run only", async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
            });
            const runCount = {
                value: 0,
            };

            const result = await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    toRuleSet([
                        {
                            name: 'final',
                            phase: RulePhase.Final,
                            run() {
                                return ['final note'];
                            },
                        },
                        {
                            name: 'quiet',
                            phase: RulePhase.Cleanup,
                            run() {
                                return [];
                            },
                        },
                        {
                            name: 'noting',
                            phase: RulePhase.Cleanup,
                            run({git}) {
                                runCount.value++;
                                if (runCount.value === 1) {
                                    git.run([
                                        'commit',
                                        '--quiet',
                                        '--allow-empty',
                                        '--no-verify',
                                        '-m',
                                        'noting',
                                    ]);
                                }
                                return [`left on run ${runCount.value}`];
                            },
                        },
                    ]),
                ],
            });

            assert.deepEquals(result.ruleNotes, [
                {
                    ruleName: 'noting',
                    notes: ['left on run 3'],
                },
                {
                    ruleName: 'final',
                    notes: ['final note'],
                },
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('groups every commit of a rule that commits in several passes', async () => {
        const {repo, reviewBase} = createRepoWithBase();
        try {
            repo.write({
                'src/app.ts': 'export const app = 2;\n',
            });
            const runCount = {
                value: 0,
            };

            const result = await runRules({
                ...baseParams,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    toRuleSet([
                        {
                            name: 'once',
                            phase: RulePhase.WholeFiles,
                            commitMessage: 'Commit once',
                            run({git}) {
                                if (runCount.value > 0) {
                                    return;
                                }
                                repo.write({
                                    'once.txt': 'once\n',
                                });
                                git.run([
                                    'add',
                                    'once.txt',
                                ]);
                            },
                        },
                        {
                            name: 'twice',
                            phase: RulePhase.WholeFiles,
                            commitMessage: 'Commit extra',
                            run({git}) {
                                runCount.value++;
                                if (runCount.value > 2) {
                                    return;
                                }
                                repo.write({
                                    [`extra-${runCount.value}.txt`]: 'extra\n',
                                });
                                git.run([
                                    'add',
                                    `extra-${runCount.value}.txt`,
                                ]);
                            },
                        },
                    ]),
                ],
            });

            assert.deepEquals(
                result.ruleCommits.map((ruleCommit) => {
                    return {
                        ruleName: ruleCommit.ruleName,
                        commitCount: ruleCommit.commitShas.length,
                    };
                }),
                [
                    {
                        ruleName: 'once',
                        commitCount: 1,
                    },
                    {
                        ruleName: 'twice',
                        commitCount: 2,
                    },
                ],
            );
        } finally {
            repo.cleanup();
        }
    });
});
