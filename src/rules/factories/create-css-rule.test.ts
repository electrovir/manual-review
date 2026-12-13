// cspell:words nsupported unvouched

import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {createCssRule} from './create-css-rule.js';
import {readStagedDiff} from './staged-diff.mock.js';

async function stageCss({
    files,
    rule = createCssRule({
        name: 'css/trivial',
    }),
}: Readonly<{
    files: Readonly<{before: Record<string, string>; after: Record<string, string>}>;
    rule?: ReturnType<typeof createCssRule>;
}>) {
    const repo = createTestRepo();
    try {
        repo.write(files.before);
        const reviewBase = repo.commitAll('base');
        repo.write(files.after);
        const workingTree = repo.snapshotWorkingTree();
        await rule.run({
            git: repo.git,
            reviewBase,
            excludePathspecs: [],
        });
        return {
            ...readStagedDiff(repo),
            stagedFiles: repo.stagedFiles(),
            stagedText: repo.git.run([
                'diff',
                '--cached',
            ]),
            workingTree,
            workingTreeAfter: repo.snapshotWorkingTree(),
            unstagedDiff: repo.git.run([
                'diff',
            ]),
        };
    } finally {
        repo.cleanup();
    }
}

/** One rule per entry, each with the entry's declaration added to it, so every one is its own hunk. */
function styleFile(declarations: ReadonlyArray<string>) {
    return [
        'export const styles = css`',
        ...declarations.flatMap((declaration, index) => {
            return [
                `    .rule${index} {`,
                '        outline: none;',
                ...(declaration
                    ? [
                          `        ${declaration}`,
                      ]
                    : []),
                '    }',
                '',
            ];
        }),
        '`;',
        '',
    ].join('\n');
}

const existingStyles = `export const styles = css\`
    .existing {
        outline: none;
    }
\`;
`;

async function stageStylesheet({before, after}: Readonly<{before: string; after: string}>) {
    return (
        await stageCss({
            files: {
                before: {
                    'src/styles.css': before,
                },
                after: {
                    'src/styles.css': after,
                },
            },
        })
    ).stagedFiles;
}

describe(createCssRule.name, () => {
    it('is opt-in and commits with a plain message', () => {
        const rule = createCssRule({
            name: 'css/trivial',
        });

        assert.deepEquals(
            {
                isOptIn: rule.isOptIn,
                commitMessage: rule.commitMessage,
            },
            {
                isOptIn: true,
                commitMessage: 'Commit trivial css changes',
            },
        );
    });

    it('stages plain declarations but not a lone style interpolation', async () => {
        const declarations = [
            'display: grid;',
            'grid-template-columns: minmax(0, 1fr) minmax(80px, 2fr) auto;',
            'gap: 8px 12px;',
            '${typeScale.caption}',
            "background-color: ${palette.tones['sage'].ink.value};",
            'text-transform: uppercase;',
        ];
        const result = await stageCss({
            files: {
                before: {
                    'src/styles.ts': styleFile(declarations.map(() => '')),
                },
                after: {
                    'src/styles.ts': styleFile(declarations),
                },
            },
        });

        assert.deepEquals(
            {
                stagedFiles: result.stagedFiles,
                unstaged: result.unstaged,
            },
            {
                stagedFiles: [
                    'src/styles.ts',
                ],
                unstaged: [
                    '+        ${typeScale.caption}',
                ],
            },
        );
    });

    it('stages whole new rules inside an existing template, style interpolation and all', async () => {
        const result = await stageCss({
            files: {
                before: {
                    'src/styles.ts': existingStyles,
                },
                after: {
                    'src/styles.ts': existingStyles.replace(
                        '    }\n',
                        `    }

    .ingredient-rows {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(80px, 2fr) auto;
        align-items: center;
        gap: 8px 12px;
        \${typeScale.caption}
    }

    .progress-track {
        height: 8px;
        border-radius: 4px;
        background-color: \${palette.tones['sage'].ink.value};
        overflow: hidden;
    }
`,
                    ),
                },
            },
        });

        assert.deepEquals(
            {
                stagedFiles: result.stagedFiles,
                unstaged: result.unstaged,
            },
            {
                stagedFiles: [
                    'src/styles.ts',
                ],
                unstaged: [],
            },
        );
    });

    it('leaves an unvouched keyword, a url, an interpolated call, and !important for review', async () => {
        const declarations = [
            'display: nsupportedField;',
            'background: url(https://example.com/x.png);',
            'width: ${computeWidth(host)};',
            'margin: 0 !important;',
            'grid-area: area2;',
            'display: -webkit-box;',
            'animation-name: slide_in;',
        ];
        const result = await stageCss({
            files: {
                before: {
                    'src/styles.ts': styleFile(declarations.map(() => '')),
                },
                after: {
                    'src/styles.ts': styleFile(declarations),
                },
            },
        });

        assert.deepEquals(result.stagedFiles, []);
    });

    it('stages an extra keyword the repo vouched for', async () => {
        const input = {
            files: {
                before: {
                    'src/styles.ts': styleFile(['']),
                },
                after: {
                    'src/styles.ts': styleFile([
                        'display: nsupportedField;',
                    ]),
                },
            },
        };

        assert.deepEquals(
            {
                withoutExtra: (await stageCss(input)).stagedFiles,
                withExtra: (
                    await stageCss({
                        ...input,
                        rule: createCssRule({
                            name: 'css/trivial',
                            extraKeywords: [
                                'nsupportedField',
                            ],
                        }),
                    })
                ).stagedFiles,
            },
            {
                withoutExtra: [],
                withExtra: [
                    'src/styles.ts',
                ],
            },
        );
    });

    it('lifts out a deleted rule but keeps a changed declaration as a pair', async () => {
        const result = await stageCss({
            files: {
                before: {
                    'src/styles.ts': `export const styles = css\`
    \${sharedStyles}

    .recipe-card-top {
        display: flex;
        gap: 8px;
    }

    .card {
        padding: 12px;
    }
\`;
`,
                },
                after: {
                    'src/styles.ts': `export const styles = css\`
    \${sharedStyles}
    \${ingredientListStyles}

    .card {
        padding: 16px;
    }
\`;
`,
                },
            },
        });

        assert.isTrue(/-\s+\.recipe-card-top \{/.test(result.stagedText));
        assert.deepEquals(result.unstaged, [
            '+    ${ingredientListStyles}',
            '-        padding: 12px;',
            '+        padding: 16px;',
        ]);
    });

    it('stages wrapped mixins, comments, and comma-separated selectors inside whole new rules', async () => {
        const result = await stageCss({
            files: {
                before: {
                    'src/styles.ts': existingStyles,
                },
                after: {
                    'src/styles.ts': existingStyles.replace(
                        '    }\n',
                        `    }

    .section-subtitle {
        \${typeScale.caption}
        color: \${palette.tones['sage'].ink.value};
    }

    .recipe-grid {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
        gap: 12px;
    }

    .recipe-card {
        display: flex;
        padding: 14px 16px;
        \${outlineCss({
            color: palette.tones['sage'].ink.value,
            size: OutlineSize.Small,
            drawAllSides: true,
        })}
        /* Thicker bottom accent, tinted per recipe via the inline border-bottom-color. */
        border-bottom-width: 4px;
    }

    .score-value {
        \${typeScale.display}
        \${weights.bold}
    }

    p,
    h3 {
        \${resetSpacing}
    }
`,
                    ),
                },
            },
        });

        assert.deepEquals(
            {
                stagedFiles: result.stagedFiles,
                unstaged: result.unstaged,
            },
            {
                stagedFiles: [
                    'src/styles.ts',
                ],
                unstaged: [],
            },
        );
    });

    it('stages a whole new style const out of a larger added block', async () => {
        const result = await stageCss({
            files: {
                before: {
                    'src/shared.ts': 'export function existing() {\n    return 1;\n}\n',
                },
                after: {
                    'src/shared.ts': `export function existing() {
    return 1;
}

export function alsoNew(count: number) {
    return count + 1;
}

/** Section styles shared by every tab. */
export const sectionStyles = css\`
    section {
        display: flex;
        gap: 12px;
    }
\`;
`,
                },
            },
        });

        assert.isTrue(result.stagedText.includes('+export const sectionStyles = css`'));
        assert.deepEquals(
            {
                stagedFiles: result.stagedFiles,
                unstaged: result.unstaged,
            },
            {
                stagedFiles: [
                    'src/shared.ts',
                ],
                unstaged: [
                    '+export function alsoNew(count: number) {',
                    '+    return count + 1;',
                    '+}',
                ],
            },
        );
    });

    it('stages a rule that closes earlier next to the sibling rule that took its place', async () => {
        const result = await stageCss({
            files: {
                before: {
                    'src/card.element.ts': `export const style = css\`
        .score-value {
            font-size: 20px;

            &.score-value-expired {
                color: red;
            }

            &.score-value-overdue {
                color: \${palette.tones['rose'].ink.value};
            }
        }

        .footer {
            padding: 4px;
        }
    \`;
`,
                },
                after: {
                    'src/card.element.ts': `export const style = css\`
        .score-value {
            font-size: 20px;

            &.score-value-expired {
                color: red;
            }
        }

        .card-flow {
            display: flex;
            flex-wrap: wrap;
            gap: 12px;

            & > .recipe-card {
                min-width: 200px;
            }
        }

        .footer {
            padding: 4px;
        }
    \`;
`,
                },
            },
        });

        assert.deepEquals(
            {
                workingTreeAfter: result.workingTreeAfter,
                stagedFiles: result.stagedFiles,
                unstagedDiff: result.unstagedDiff,
            },
            {
                workingTreeAfter: result.workingTree,
                stagedFiles: [
                    'src/card.element.ts',
                ],
                unstagedDiff: '',
            },
        );
    });

    it('leaves a renamed selector, with or without a changed declaration, for review', async () => {
        assert.deepEquals(
            [
                await stageStylesheet({
                    before: '.a {\n    padding: 12px;\n}\n',
                    after: '.b {\n    padding: 99px;\n}\n',
                }),
                await stageStylesheet({
                    before: '@media (min-width: 100px) {\n    .a {\n        gap: 4px;\n    }\n}\n',
                    after: '@media (min-width: 900px) {\n    .a {\n        gap: 4px;\n    }\n}\n',
                }),
            ],
            [
                [],
                [],
            ],
        );
    });

    it('leaves hunks too far apart to share a region together', async () => {
        const declarations = [
            'display: grid;',
            '',
            '',
            '',
            '',
            'gap: 8px;',
        ];
        const result = await stageCss({
            files: {
                before: {
                    'src/styles.ts': styleFile(declarations.map(() => '')),
                },
                after: {
                    'src/styles.ts': styleFile(declarations),
                },
            },
        });

        assert.deepEquals(result.staged, [
            '+        display: grid;',
            '+        gap: 8px;',
        ]);
    });

    it('leaves a template that never closes and a declaration that never finishes for review', async () => {
        const result = await stageCss({
            files: {
                before: {
                    'src/open.ts':
                        'export const styles = css`\n    .a {\n        display: block\n    }\n',
                    'src/unfinished.ts':
                        'export const styles = css`\n    .a {\n        display: block\n    }\n`;\n',
                },
                after: {
                    'src/open.ts':
                        'export const styles = css`\n    .a {\n        display: grid\n    }\n',
                    'src/unfinished.ts':
                        'export const styles = css`\n    .a {\n        display: grid\n    }\n`;\n',
                },
            },
        });

        assert.deepEquals(result.stagedFiles, []);
    });

    it('skips a brand-new file', async () => {
        const result = await stageCss({
            files: {
                before: {
                    'src/a.css': '.row {\n    display: block;\n}\n',
                },
                after: {
                    'src/new.css': '.row {\n    display: block;\n}\n',
                },
            },
        });

        assert.deepEquals(result.stagedFiles, []);
    });

    it('stages plain declarations in a css file', async () => {
        const result = await stageCss({
            files: {
                before: {
                    'src/a.css': '.row {\n    display: block;\n}\n',
                },
                after: {
                    'src/a.css': '.row {\n    display: block;\n    gap: 8px;\n}\n',
                },
            },
        });

        assert.deepEquals(result.stagedFiles, [
            'src/a.css',
        ]);
    });
});
