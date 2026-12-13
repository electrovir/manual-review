import {assert} from '@augment-vir/assert';
import {createArray} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {toChangedLines} from '../factories/staged-diff.mock.js';
import {fileRenamesRule} from './file-renames.js';
import {runSingleRule} from './run-single-rule.mock.js';

const uiDir = 'packages/frontend/src/ui';

describe(fileRenamesRule.name, () => {
    it('commits a similar deleted and new pair as a rename with the old content, plus specifier-only import updates', async () => {
        const repo = createTestRepo();
        try {
            const cardBody = createArray(
                20,
                (index) => `export const line${index} = ${index};`,
            ).join('\n');
            const oldCard = `import {css} from 'element-vir';\n\n${cardBody}\n\nexport const ExampleCard = 'card';\n`;
            const newDropdown = `import {css} from 'element-vir';\n\n${cardBody}\n\nexport const ExampleDropdown = 'dropdown';\nexport const extra = true;\n`;
            repo.write({
                [`${uiDir}/card.element.ts`]: oldCard,
                [`${uiDir}/step.element.ts`]:
                    "import {line1} from './card.element.js';\nexport const step = line1;\n",
                [`${uiDir}/page.element.ts`]:
                    "import {ExampleCard} from './card.element.js';\nexport const page = ExampleCard;\n",
                [`${uiDir}/far.element.ts`]:
                    "import {line2} from '@example/frontend/src/ui/card.element.js';\nexport const far = line2;\n",
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                `${uiDir}/card.element.ts`,
            ]);
            repo.write({
                [`${uiDir}/dropdown.element.ts`]: newDropdown,
                [`${uiDir}/unrelated.element.ts`]: "export const somethingElse = 'brand new';\n",
                [`${uiDir}/step.element.ts`]:
                    "import {line1} from './dropdown.element.js';\nexport const step = line1;\n",
                [`${uiDir}/page.element.ts`]:
                    "import {ExampleDropdown} from './dropdown.element.js';\nexport const page = ExampleDropdown;\n",
                [`${uiDir}/far.element.ts`]:
                    "import {line2} from '@example/frontend/src/ui/dropdown.element.js';\nexport const far = line2;\n",
            });
            const before = repo.snapshotWorkingTree();

            const result = await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
            });

            const renameSubject = `Rename ${uiDir}/card.element.ts to ${uiDir}/dropdown.element.ts`;
            const renameBody = repo.git
                .run([
                    'log',
                    '--format=%b',
                    '-1',
                    '--skip=1',
                ])
                .trim();
            assert.deepEquals(
                {
                    ruleNames: result.ruleCommits.map(({ruleName}) => ruleName),
                    log: repo.log(),
                    workingTreeUnchanged: repo.snapshotWorkingTree(),
                    staged: repo.stagedFiles(),
                    committedDropdown: repo.git.run([
                        'show',
                        `HEAD~1:${uiDir}/dropdown.element.ts`,
                    ]),
                    renameStatus: repo.git
                        .run([
                            'show',
                            '--name-status',
                            '--format=',
                            '-M',
                            'HEAD~1',
                        ])
                        .trim()
                        .split('\n')
                        .map((line) => line.replace(/^R\d+/, 'R')),
                    stepDiff: repo.git.run([
                        'diff',
                        '--',
                        `${uiDir}/step.element.ts`,
                    ]),
                    farDiff: repo.git.run([
                        'diff',
                        '--',
                        `${uiDir}/far.element.ts`,
                    ]),
                    bodyIncludesImports:
                        renameBody.includes(`${uiDir}/step.element.ts`) &&
                        renameBody.includes(`${uiDir}/far.element.ts`),
                },
                {
                    ruleNames: [
                        'generic/file-renames',
                        'core/new-files-empty',
                    ],
                    log: [
                        'Create new files empty',
                        renameSubject,
                        'base',
                    ],
                    workingTreeUnchanged: before,
                    staged: [],
                    committedDropdown: `// REVIEW NOTE: dropdown.element.ts was renamed from ${uiDir}/card.element.ts. 3 files import it.\n${oldCard}`,
                    renameStatus: [
                        `R\t${uiDir}/card.element.ts\t${uiDir}/dropdown.element.ts`,
                        `M\t${uiDir}/far.element.ts`,
                        `M\t${uiDir}/step.element.ts`,
                    ],
                    stepDiff: '',
                    farDiff: '',
                    bodyIncludesImports: true,
                },
            );

            const remaining = repo.git.run([
                'diff',
                '--',
                `${uiDir}/dropdown.element.ts`,
                `${uiDir}/page.element.ts`,
            ]);
            assert.deepEquals(
                toChangedLines(remaining).toSorted(),
                [
                    "+export const ExampleDropdown = 'dropdown';",
                    '+export const extra = true;',
                    "+import {ExampleDropdown} from './dropdown.element.js';",
                    '+export const page = ExampleDropdown;',
                    "-export const ExampleCard = 'card';",
                    `-// REVIEW NOTE: dropdown.element.ts was renamed from ${uiDir}/card.element.ts. 3 files import it.`,
                    "-import {ExampleCard} from './card.element.js';",
                    '-export const page = ExampleCard;',
                ].toSorted(),
            );
        } finally {
            repo.cleanup();
        }
    });

    it('does not pair files below the similarity threshold', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'src/a.ts',
            ]);
            repo.write({
                'src/z.ts':
                    'export const x = 9;\nexport const y = 8;\nexport const a = 1;\nexport const q = 0;\n',
            });

            const result = await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
            });

            assert.deepEquals(
                {
                    ruleNames: result.ruleCommits.map(({ruleName}) => ruleName),
                    log: repo.log(),
                },
                {
                    ruleNames: [
                        'core/new-files-empty',
                    ],
                    log: [
                        'Create new files empty',
                        'base',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits a non-code file rename without a review note', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'docs/old.md': 'one\ntwo\nthree\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'docs/old.md',
            ]);
            repo.write({
                'docs/new.md': 'one\ntwo\nthree\nfour\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
            });

            assert.deepEquals(
                repo.git.run([
                    'show',
                    'HEAD:docs/new.md',
                ]),
                'one\ntwo\nthree\n',
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits every distinct pair when several files are renamed at once', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'docs/alpha.md': 'alpha one\nalpha two\nalpha three\n',
                'docs/beta.md': 'beta one\nbeta two\nbeta three\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'docs/alpha.md',
                'docs/beta.md',
            ]);
            repo.write({
                'docs/gamma.md': 'alpha one\nalpha two\nalpha three\nalpha four\n',
                'docs/delta.md': 'beta one\nbeta two\nbeta three\nbeta four\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
            });

            assert.deepEquals(repo.log().toSorted(), [
                'Rename docs/alpha.md to docs/gamma.md',
                'Rename docs/beta.md to docs/delta.md',
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('commits an identical non-text file as a rename without a review note', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'assets/old.bin': 'binary-ish\n',
                'assets/other.bin': 'different\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'assets/old.bin',
                'assets/other.bin',
            ]);
            repo.write({
                'assets/new.bin': 'binary-ish\n',
                'assets/changed.bin': 'edited\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: repo.git.run([
                        'show',
                        'HEAD~1:assets/new.bin',
                    ]),
                },
                {
                    log: [
                        'Create new files empty',
                        'Rename assets/old.bin to assets/new.bin',
                        'base',
                    ],
                    committed: 'binary-ish\n',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits the rename of an alwaysReview file and leaves its edits for review', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'db/old.prisma': 'model A {\n    id Int\n    name String\n}\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'db/old.prisma',
            ]);
            repo.write({
                'db/new.prisma': 'model A {\n    id Int\n    name String\n    age Int\n}\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
                alwaysReview: [
                    '*.prisma',
                ],
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    left: toChangedLines(
                        repo.git.run([
                            'diff',
                            'HEAD',
                        ]),
                    ),
                },
                {
                    log: [
                        'Rename db/old.prisma to db/new.prisma',
                        'base',
                    ],
                    left: [
                        '+    age Int',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a file that moved out of alwaysReview unpaired and an alwaysReview importer for review', async () => {
        const repo = createTestRepo();
        try {
            const table = "export const table = 'users';\nexport const key = 'id';\n";
            const card = "export const card = 'card';\nexport const size = 1;\n";
            repo.write({
                'db/old.ts': table,
                'src/card.ts': card,
                'src/page.ts': "import {card} from './card.js';\nexport const page = card;\n",
                'db/schema.ts':
                    "import {card} from '../src/card.js';\nexport const schema = card;\n",
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'db/old.ts',
                'src/card.ts',
            ]);
            repo.write({
                'lib/new.ts': table,
                'src/panel.ts': card,
                'src/page.ts': "import {card} from './panel.js';\nexport const page = card;\n",
                'db/schema.ts':
                    "import {card} from '../src/panel.js';\nexport const schema = card;\n",
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
                alwaysReview: [
                    'db/*',
                ],
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    pageLines: toChangedLines(
                        repo.git.run([
                            'diff',
                            '--',
                            'src/page.ts',
                        ]),
                    ),
                    schemaLines: toChangedLines(
                        repo.git.run([
                            'diff',
                            '--',
                            'db/schema.ts',
                        ]),
                    ),
                },
                {
                    log: [
                        'Create new files empty',
                        'Rename src/card.ts to src/panel.ts',
                        'base',
                    ],
                    pageLines: [],
                    schemaLines: [
                        "-import {card} from '../src/card.js';",
                        "+import {card} from '../src/panel.js';",
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('pairs a file of blank lines with an empty new file and leaves a text file unpaired', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'docs/blank.md': '\n\n',
                'docs/text.md': 'one\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'docs/blank.md',
                'docs/text.md',
            ]);
            repo.write({
                'docs/empty.md': '',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
            });

            assert.deepEquals(repo.log(), [
                'Rename docs/blank.md to docs/empty.md',
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('pairs a deleted file with only one of two identical new files', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'docs/old.md': 'one\ntwo\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'docs/old.md',
            ]);
            repo.write({
                'docs/copy-a.md': 'one\ntwo\n',
                'docs/copy-b.md': 'one\ntwo\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
            });

            assert.deepEquals(
                repo.log().filter((subject) => subject.startsWith('Rename')),
                [
                    'Rename docs/old.md to docs/copy-a.md',
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('skips a deleted file whose path also matches other index entries as a pathspec', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'docs/[a].md': 'one\ntwo\n',
                'docs/a.md': 'three\nfour\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'docs/[a].md',
            ]);
            repo.write({
                'docs/new.md': 'one\ntwo\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
            });

            assert.deepEquals(
                repo.log().filter((subject) => subject.startsWith('Rename')),
                [],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('counts one importer and leaves unrelated imports alone', async () => {
        const repo = createTestRepo();
        try {
            const body = createArray(10, (index) => `export const line${index} = ${index};`).join(
                '\n',
            );
            repo.write({
                'src/old-name.ts': `${body}\n`,
                'src/user.ts':
                    "import {line1} from './old-name.js';\nimport {gone} from './gone.js';\nexport const user = [line1, gone];\n",
                'src/mention.ts':
                    "import {x} from './sibling.js';\n// new-name is mentioned here.\nexport const mention = x;\n",
            });
            const reviewBase = repo.commitAll('base');
            repo.remove([
                'src/old-name.ts',
            ]);
            repo.write({
                'src/new-name.ts': `${body}\n`,
                'src/user.ts':
                    "import {line1} from './new-name.js';\nexport const user = [line1];\n",
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: fileRenamesRule,
            });

            assert.strictEquals(
                repo.git
                    .run([
                        'show',
                        'HEAD:src/new-name.ts',
                    ])
                    .split('\n')[0],
                '// REVIEW NOTE: new-name.ts was renamed from src/old-name.ts. 1 file import it.',
            );
        } finally {
            repo.cleanup();
        }
    });
});
