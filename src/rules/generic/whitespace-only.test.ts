import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo, type TestRepo} from '../../git/test-repo.mock.js';
import {toChangedLines} from '../factories/staged-diff.mock.js';
import {runSingleRule} from './run-single-rule.mock.js';
import {whitespaceOnlyRule} from './whitespace-only.js';

function listCommittedFiles(repo: TestRepo, ref = 'HEAD') {
    return repo.git
        .runNulSeparated([
            'show',
            '--name-only',
            '--format=',
            '-z',
            ref,
        ])
        .toSorted();
}

describe(whitespaceOnlyRule.name, () => {
    it('commits whitespace-only hunks, leaves real changes, and deletes files left with only whitespace and comments', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/mixed.ts':
                    'const first = 1;\n\n\nfunction second() {\n  return 2;\n}\nconst third = 3;\n',
                'src/only-space.txt': 'Hello world\n\nSecond paragraph\n',
                'src/blank.txt': '\n\n   \n\t\n',
                'src/comments-only.ts':
                    '/* eslint-disable sonarjs/no-hardcoded-ip */\n\n// nothing left\n\n',
                'src/content.txt': 'keep me\n',
                'src/still-present.txt': '\n\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/mixed.ts':
                    'const first = 1;\n\nfunction second() {\n\treturn 2;\n}\nconst third = 4;\n',
                'src/only-space.txt': 'Hello world\n\n\nSecond paragraph  \n',
            });
            repo.remove([
                'src/blank.txt',
                'src/comments-only.ts',
                'src/content.txt',
            ]);

            await runSingleRule({
                repo,
                reviewBase,
                rule: whitespaceOnlyRule,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committedFiles: listCommittedFiles(repo),
                    committedMixed: toChangedLines(
                        repo.git.run([
                            'show',
                            '--format=',
                            'HEAD',
                            '--',
                            'src/mixed.ts',
                        ]),
                    ),
                    status: repo.statusShort(),
                },
                {
                    log: [
                        'Commit whitespace-only changes',
                        'base',
                    ],
                    committedFiles: [
                        'src/blank.txt',
                        'src/comments-only.ts',
                        'src/mixed.ts',
                        'src/only-space.txt',
                    ],
                    committedMixed: [
                        '-  return 2;',
                        '+\treturn 2;',
                    ],
                    status: [
                        ' D src/content.txt',
                        ' M src/mixed.ts',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a reordered statement, a changed space inside a string literal, and a re-indented YAML file for review', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/reorder.ts': 'function run() {\n    validate();\n    save();\n}\n',
                'src/message.ts': "const message = 'hello world';\n",
                'src/config.yml': 'a:\n  b: 1\n',
                'src/spacing.ts': 'const value=1;\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/reorder.ts': 'function run() {\n    save();\n    validate();\n}\n',
                'src/message.ts': "const message = 'helloworld';\n",
                'src/config.yml': 'a:\nb: 1\n',
                'src/spacing.ts': 'const value = 1;\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: whitespaceOnlyRule,
            });

            assert.deepEquals(
                {
                    committedFiles: listCommittedFiles(repo),
                    status: repo.statusShort(),
                },
                {
                    committedFiles: [
                        'src/spacing.ts',
                    ],
                    status: [
                        ' M src/config.yml',
                        ' M src/message.ts',
                        ' M src/reorder.ts',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits a re-wrapped call (whitespace plus trailing comma) at the edge of a hunk that also has a real change', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/activity.ts': `function render() {
    if (kind === 'a') {
        return html\`
            <div class="step-content">
                \${formatUnit(step.extra.unitName, unitTable)}
            </div>
        \`;
    } else if (kind === 'b') {
        const noteLines = [
            renderLine({label: labels.hint, content: step.extra.cookingTip}),
        ];
        return noteLines;
    }
}
`,
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/activity.ts': `function render() {
    if (kind === 'a') {
        return html\`
            <div class="step-content">
                \${formatUnit(
                    step.extra.unitName,
                    unitTable,
                )}
            </div>
        \`;
    } else if (kind === 'b' && enabled) {
        const noteLines = [
            renderLine({
                label: labels.hint,
                content: step.extra.cookingTip,
            }),
        ];
        return noteLines;
    }
}
`,
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: whitespaceOnlyRule,
            });

            const committed = repo.git.run([
                'show',
                '--format=',
                'HEAD',
            ]);
            assert.deepEquals(
                {
                    committedFiles: listCommittedFiles(repo),
                    committedWrapsAreIn: [
                        '+                ${formatUnit(',
                        '+                    unitTable,',
                        '+                content: step.extra.cookingTip,',
                    ].every((line) => committed.includes(line)),
                    committedHasRealChange: committed.includes('enabled'),
                    remaining: toChangedLines(
                        repo.git.run([
                            'diff',
                            '--',
                            'src/activity.ts',
                        ]),
                    ),
                },
                {
                    committedFiles: [
                        'src/activity.ts',
                    ],
                    committedWrapsAreIn: true,
                    committedHasRealChange: false,
                    remaining: [
                        "-    } else if (kind === 'b') {",
                        "+    } else if (kind === 'b' && enabled) {",
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('pairs a re-wrapped block whose trailing comma sits on its own line, even when the old and new lines fall in neighboring hunks', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/activity.ts': `function content() {
    if (kind === 'a') {
        return first();
    } else if (kind === 'b') {
        const stepTitle = getTitleText(step.extra.title, unitTable);
        const noteLines = [
            renderLine({label: labels.reason, content: step.extra.cookingTip}),
        ];
        return html\`<div>\${stepTitle}\${noteLines}</div>\`;
    }
    return undefined;
}
`,
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/activity.ts': `function content() {
    const renderers = {
        a: () => {
            return first();
        },
        b: () => {
            if (kind !== 'b') {
                return undefined;
            }

            const stepTitle = getTitleText(
                step.extra.title,
                unitTable,
            );
            const noteLines = [
                renderLine({
                    label: labels.reason,
                    content: step.extra.cookingTip,
                }),
            ];
            return html\`<div>\${stepTitle}\${noteLines}</div>\`;
        },
    };
    return renderers[kind]?.();
}
`,
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: whitespaceOnlyRule,
            });

            const remaining = repo.git.run([
                'diff',
                '--',
                'src/activity.ts',
            ]);
            assert.deepEquals(
                {
                    committedFiles: listCommittedFiles(repo),
                    committed: toChangedLines(
                        repo.git.run([
                            'show',
                            '--format=',
                            'HEAD',
                        ]),
                    ),
                    remainingHasPairedCode: remaining.includes('cookingTip'),
                    remainingHasNewBlock: remaining.includes('+    const renderers = {'),
                },
                {
                    committedFiles: [
                        'src/activity.ts',
                    ],
                    committed: [
                        '-        return first();',
                        '+            return first();',
                        '-        const stepTitle = getTitleText(step.extra.title, unitTable);',
                        '-        const noteLines = [',
                        '-            renderLine({label: labels.reason, content: step.extra.cookingTip}),',
                        '-        ];',
                        '-        return html`<div>${stepTitle}${noteLines}</div>`;',
                        '+            const stepTitle = getTitleText(',
                        '+                step.extra.title,',
                        '+                unitTable,',
                        '+            );',
                        '+            const noteLines = [',
                        '+                renderLine({',
                        '+                    label: labels.reason,',
                        '+                    content: step.extra.cookingTip,',
                        '+                }),',
                        '+            ];',
                        '+            return html`<div>${stepTitle}${noteLines}</div>`;',
                    ],
                    remainingHasPairedCode: false,
                    remainingHasNewBlock: true,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('pairs a re-indented block whose closing line the diff kept as unchanged', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/documents.ts': `const documents = [
    ...(first ? [first] : []),
    ...[
        TypeA,
        TypeB,
    ].flatMap((type) => {
        return links.filter((link) => {
            return link.type === type;
        });
    }),
].map((link) => {
    return {
        id: link.id,
        hash: link.hash,
        name: resolveName(link),
    };
});
`,
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/documents.ts': `const documents = [
    ...[
        ...(first ? [first] : []),
        ...links.filter((link) => {
            return config[link.type].isForm;
        }),
    ].map((link) => {
        return {
            id: link.id,
            hash: link.hash,
            name: resolveName(link),
        };
    }),
    ...notes.map((note) => {
        return {
            id: note.link.id,
        };
    }),
];
`,
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: whitespaceOnlyRule,
            });

            assert.deepEquals(
                toChangedLines(
                    repo.git.run([
                        'show',
                        '--format=',
                        'HEAD',
                    ]),
                ),
                [
                    '-    ...(first ? [first] : []),',
                    '+        ...(first ? [first] : []),',
                    '-].map((link) => {',
                    '-    return {',
                    '-        id: link.id,',
                    '-        hash: link.hash,',
                    '-        name: resolveName(link),',
                    '-    };',
                    '+    ].map((link) => {',
                    '+        return {',
                    '+            id: link.id,',
                    '+            hash: link.hash,',
                    '+            name: resolveName(link),',
                    '+        };',
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('pairs a re-indented block rather than a short line that also appears further down', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/run.ts': `function run() {
    if (ready) {
        start(first, second);
        finish(first, second);
    }
}
`,
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/run.ts': `function run() {
    for (const item of items) {
        while (item.waiting) {
            start(first, second);
            finish(first, second);
        }
        if (item.done) {
            if (ready) {
                log(item);
            }
        }
    }
}
`,
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: whitespaceOnlyRule,
            });

            assert.deepEquals(
                toChangedLines(
                    repo.git.run([
                        'show',
                        '--format=',
                        'HEAD',
                    ]),
                ),
                [
                    '-        start(first, second);',
                    '-        finish(first, second);',
                    '+            start(first, second);',
                    '+            finish(first, second);',
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('still commits a re-indent of an alwaysReview file', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'db/schema.prisma': 'model A {\n  id Int\n}\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'db/schema.prisma': 'model A {\n    id Int\n}\n',
                'db/extra.txt': 'x\n',
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: whitespaceOnlyRule,
                alwaysReview: [
                    '*schema.prisma',
                ],
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committedFiles: listCommittedFiles(repo, 'HEAD~1'),
                },
                {
                    log: [
                        'Create new files empty',
                        'Commit whitespace-only changes',
                        'base',
                    ],
                    committedFiles: [
                        'db/schema.prisma',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a re-indented region for review when its lines repeat too often to pair', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': '    count();\n'.repeat(1500),
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/a.ts': `${'count();\n'.repeat(1500)}other();\n`,
            });

            await runSingleRule({
                repo,
                reviewBase,
                rule: whitespaceOnlyRule,
            });

            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });
});
