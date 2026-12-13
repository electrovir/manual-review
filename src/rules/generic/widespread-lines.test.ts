import {assert} from '@augment-vir/assert';
import {createArray, typedObjectFromEntries} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {runSingleRule} from './run-single-rule.mock.js';
import {widespreadLinesRule} from './widespread-lines.js';

const rateLimitLine = '                cachePolicy: CachePolicy.General,';
const subject = 'Widespread change: cachePolicy: CachePolicy.General';

function endpointFile({importLine, body}: Readonly<{importLine: string; body: string}>) {
    return `import {HttpMethod} from '@catalog/api';
${importLine}

export const somePage = definePage({
    customProps: {
${body}        access: AccessLevel.Any,
    },
});
`;
}

function createEndpointFiles({count, isBefore}: Readonly<{count: number; isBefore: boolean}>) {
    return typedObjectFromEntries(
        createArray(count, (index) => {
            return [
                `src/pages/file-${index}.pages.ts`,
                isBefore
                    ? endpointFile({
                          importLine:
                              "import {AccessLevel, definePage} from '../util/define-page.js';",
                          body: '',
                      })
                    : endpointFile({
                          importLine:
                              "import {AccessLevel, CachePolicy, definePage} from '../util/define-page.js';",
                          body: `${rateLimitLine}\n`,
                      }),
            ] as const;
        }),
    );
}

describe(widespreadLinesRule.name, () => {
    it('commits the repeated line with its import rewrite, leaving rarer lines alone', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                ...createEndpointFiles({
                    count: 12,
                    isBefore: true,
                }),
                'src/pages/multi.pages.ts': endpointFile({
                    importLine:
                        "import {\n    AccessLevel,\n    definePage,\n} from '../util/define-page.js';",
                    body: '',
                }),
                'src/pages/private.pages.ts': endpointFile({
                    importLine: "import {AccessLevel, definePage} from '../util/define-page.js';",
                    body: '',
                }),
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                ...createEndpointFiles({
                    count: 12,
                    isBefore: false,
                }),
                'src/pages/multi.pages.ts': endpointFile({
                    importLine:
                        "import {\n    AccessLevel,\n    CachePolicy,\n    definePage,\n} from '../util/define-page.js';",
                    body: '    cachePolicy:   CachePolicy.General,\n',
                }),
                'src/pages/private.pages.ts': endpointFile({
                    importLine:
                        "import {AccessLevel, CachePolicy, definePage} from '../util/define-page.js';",
                    body: '                cachePolicy: CachePolicy.Private,\n',
                }),
            });
            const before = repo.snapshotWorkingTree();

            await runSingleRule({
                repo,
                reviewBase,
                rule: widespreadLinesRule,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    staged: repo.stagedFiles(),
                    workingTree: repo.snapshotWorkingTree(),
                    commitBody: repo.git
                        .run([
                            'log',
                            '-1',
                            '--format=%b',
                        ])
                        .trim(),
                    filesWithChangesLeft: repo.git.runNulSeparated([
                        'diff',
                        '--name-only',
                        '-z',
                    ]),
                    multi: repo.commitLines('HEAD', 'src/pages/multi.pages.ts'),
                    single: repo.commitLines('HEAD', 'src/pages/file-0.pages.ts').removed,
                },
                {
                    log: [
                        subject,
                        'base',
                    ],
                    staged: [],
                    workingTree: before,
                    commitBody: 'Added 13 times across 13 files.',
                    filesWithChangesLeft: [
                        'src/pages/private.pages.ts',
                    ],
                    multi: {
                        added: [
                            '    CachePolicy,',
                            '    cachePolicy:   CachePolicy.General,',
                        ],
                        removed: [],
                    },
                    single: [
                        "import {AccessLevel, definePage} from '../util/define-page.js';",
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits a line removed alone from many files', async () => {
        const repo = createTestRepo();
        try {
            repo.write(
                createEndpointFiles({
                    count: 12,
                    isBefore: false,
                }),
            );
            const reviewBase = repo.commitAll('base');
            repo.write(
                createEndpointFiles({
                    count: 12,
                    isBefore: true,
                }),
            );

            await runSingleRule({
                repo,
                reviewBase,
                rule: widespreadLinesRule,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    commitBody: repo.git
                        .run([
                            'log',
                            '-1',
                            '--format=%b',
                        ])
                        .trim(),
                },
                {
                    log: [
                        subject,
                        'base',
                    ],
                    commitBody: 'Removed 12 times across 12 files.',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves the repeated line unstaged where it sits inside a larger added block', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                ...createEndpointFiles({
                    count: 12,
                    isBefore: true,
                }),
                'src/upload.ts':
                    'export function upload(parts: string[]) {\n    return parts;\n}\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                ...createEndpointFiles({
                    count: 12,
                    isBefore: false,
                }),
                'src/upload.ts': `export function upload(parts: string[]) {
    refreshCache({
        parts,
        ${rateLimitLine.trim()}
    });
    return parts;
}
`,
            });
            const before = repo.snapshotWorkingTree();

            await runSingleRule({
                repo,
                reviewBase,
                rule: widespreadLinesRule,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    workingTree: repo.snapshotWorkingTree(),
                    uploadCommit: repo.commitLines('HEAD', 'src/upload.ts'),
                    filesWithChangesLeft: repo.git.runNulSeparated([
                        'diff',
                        '--name-only',
                        '-z',
                    ]),
                },
                {
                    log: [
                        subject,
                        'base',
                    ],
                    workingTree: before,
                    uploadCommit: {
                        added: [],
                        removed: [],
                    },
                    filesWithChangesLeft: [
                        'src/upload.ts',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a matching line inside an import list unstaged and out of the count', async () => {
        const repo = createTestRepo();
        try {
            function toFiles(isBefore: boolean) {
                return {
                    ...typedObjectFromEntries(
                        createArray(11, (index) => {
                            return [
                                `src/config-${index}.ts`,
                                `export const config${index} = {\n    id: ${index},\n${isBefore ? '' : '    useState,\n'}};\n`,
                            ] as const;
                        }),
                    ),
                    'src/imports.ts': `import {\n    useEffect,\n${isBefore ? '' : '    useState,\n'}} from 'react';\n`,
                };
            }
            repo.write(toFiles(true));
            const reviewBase = repo.commitAll('base');
            repo.write(toFiles(false));

            await runSingleRule({
                repo,
                reviewBase,
                rule: widespreadLinesRule,
            });

            assert.deepEquals(
                {
                    commitBody: repo.git
                        .run([
                            'log',
                            '-1',
                            '--format=%b',
                        ])
                        .trim(),
                    filesWithChangesLeft: repo.git.runNulSeparated([
                        'diff',
                        '--name-only',
                        '-z',
                    ]),
                },
                {
                    commitBody: 'Added 11 times across 11 files.',
                    filesWithChangesLeft: [
                        'src/imports.ts',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('ignores lines with no letters or digits even when they repeat', async () => {
        const repo = createTestRepo();
        try {
            function toFiles(isBefore: boolean) {
                return typedObjectFromEntries(
                    createArray(15, (index) => {
                        return [
                            `src/thing-${index}.ts`,
                            isBefore
                                ? `export const thing${index} = {\n    value: ${index},\n};\n`
                                : `export const thing${index} = {\n    value: ${index},\n    extra${index}: true,\n};\n/**\n * doc ${index}\n */\n`,
                        ] as const;
                    }),
                );
            }
            repo.write(toFiles(true));
            const reviewBase = repo.commitAll('base');
            repo.write(toFiles(false));

            const result = await runSingleRule({
                repo,
                reviewBase,
                rule: widespreadLinesRule,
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
});
