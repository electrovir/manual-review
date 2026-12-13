import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {toChangedLines} from '../factories/staged-diff.mock.js';
import {renamesRule} from './renames.js';

function createRepoWithBase(files: Readonly<Record<string, string>>) {
    const repo = createTestRepo();
    repo.write(files);
    return {
        repo,
        reviewBase: repo.commitAll('base'),
    };
}

async function runRenames({
    repo,
    reviewBase,
}: Readonly<{repo: ReturnType<typeof createTestRepo>; reviewBase: string}>) {
    await renamesRule.run({
        git: repo.git,
        reviewBase,
        excludePathspecs: [],
    });
}

function readCommitBody(repo: ReturnType<typeof createTestRepo>, ref = 'HEAD') {
    return repo.git
        .run([
            'log',
            '-1',
            '--format=%b',
            ref,
        ])
        .trim();
}

/** Added and removed lines of the working-tree diff, with their +/- markers. */
function readChangedLines(repo: ReturnType<typeof createTestRepo>, path?: string) {
    return toChangedLines(
        repo.git.run([
            'diff',
            ...(path
                ? [
                      '--',
                      path,
                  ]
                : []),
        ]),
    );
}

const shelfResponsePath = 'packages/common/src/data/shelf-list-response.ts';
const shelfIndexPath = 'packages/common/src/index.ts';
const shelfPagePath = 'packages/frontend/src/ui/elements/shelf-page.element.ts';
const bookCardPath = 'packages/frontend/src/ui/elements/book-card.element.ts';
const shelfResponseBefore = `export type ShelfListResponse = ReadonlyArray<{
    books: ReadonlyArray<{id: string; bookTitle: string}>;
}>;
`;
const shelfPageBefore = `import {type ArrayElement} from '@augment-vir/common';
import {type ShelfListResponse} from '@catalog/common/src/data/shelf-list-response.js';

export type ShelfPageState = {
    selectedShelf: ArrayElement<ShelfListResponse> | undefined;
    selectedBook: ArrayElement<ArrayElement<ShelfListResponse>['books']>;
};
`;
const bookCardBefore = `import {type ShelfListResponse} from '@catalog/common/src/data/shelf-list-response.js';

export function bookCount(shelves: ShelfListResponse): number {
    return shelves.reduce((count, shelf) => count + shelf.books.length, 0);
}
`;
const shelfResponseWithDetails = `${shelfResponseBefore}
export type ShelfDetailsResponse = ReadonlyArray<{
    books: ReadonlyArray<{id: string; bookTitle: string; bookTags: string[]}>;
}>;
`;

function createShelfRepo() {
    return createRepoWithBase({
        [shelfResponsePath]: shelfResponseBefore,
        [shelfIndexPath]: "export type {ShelfListResponse} from './data/shelf-list-response.js';\n",
        [shelfPagePath]: shelfPageBefore,
        [bookCardPath]: bookCardBefore,
    });
}

function toDetails(content: string) {
    return content.replaceAll('ShelfListResponse', 'ShelfDetailsResponse');
}

describe('renamesRule', () => {
    it('commits pure rename lines and leaves lines that also changed shape', async () => {
        const {repo, reviewBase} = createRepoWithBase({
            'src/forecast-panel.ts': `export function createForecastPanel() {
    return combine({
        tempChart: {seriesId: tempChart.series.id},
    }).map((resolvedTempChartConfig) => {
        return {
            tempChart: resolvedTempChartConfig,
            panelGroup,
        };
    });
}
`,
        });
        try {
            repo.write({
                'src/forecast-panel.ts': `export function createForecastPanel() {
    return combine({
        tempChart: {seriesId: tempChart.series.id},
        windChart: {gauge: windChart.units.label},
    }).map((resolvedConfig) => {
        return {
            ...resolvedConfig,
            panelGroup,
        };
    });
}
`,
            });
            const before = repo.snapshotWorkingTree();

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    workingTree: repo.snapshotWorkingTree(),
                    staged: repo.stagedFiles(),
                    commit: repo.commitLines('HEAD', 'src/forecast-panel.ts'),
                    leftover: readChangedLines(repo),
                },
                {
                    log: [
                        'Rename resolvedTempChartConfig to resolvedConfig',
                        'base',
                    ],
                    workingTree: before,
                    staged: [],
                    commit: {
                        added: [
                            '    // REVIEW NOTE: resolvedConfig was renamed from resolvedTempChartConfig.',
                            '    }).map((resolvedConfig) => {',
                        ],
                        removed: [
                            '    }).map((resolvedTempChartConfig) => {',
                        ],
                    },
                    leftover: [
                        '-    // REVIEW NOTE: resolvedConfig was renamed from resolvedTempChartConfig.',
                        '+        windChart: {gauge: windChart.units.label},',
                        '-            tempChart: resolvedTempChartConfig,',
                        '+            ...resolvedConfig,',
                    ],
                },
            );
            assert.matches(
                readCommitBody(repo),
                /1 other line mentioning resolvedTempChartConfig also changed shape and is left for review/,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('keeps a later rename aligned after an earlier commit shifted the file', async () => {
        const labelsBefore = `function pickColor(label: string | undefined) {
    return normalizeShelfLabel(label);
}

function rankLabel({
    label,
}: Readonly<{
    label: string | undefined;
}>): number {
    const normalized = normalizeShelfLabel(label);

    return normalized == undefined ? 0 : 1;
}
`;
        const {repo, reviewBase} = createRepoWithBase({
            'src/labels.ts': labelsBefore,
        });
        try {
            repo.write({
                'src/labels.ts': labelsBefore
                    .replaceAll('normalizeShelfLabel', 'normalizeTagLabel')
                    .replace('function rankLabel({', 'function rankTagLabel({'),
            });
            const before = repo.snapshotWorkingTree();

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    workingTree: repo.snapshotWorkingTree(),
                    second: repo.commitLines('HEAD', 'src/labels.ts'),
                    leftover: readChangedLines(repo),
                },
                {
                    log: [
                        'Rename rankLabel to rankTagLabel',
                        'Rename normalizeShelfLabel to normalizeTagLabel',
                        'base',
                    ],
                    workingTree: before,
                    second: {
                        added: [
                            '// REVIEW NOTE: rankTagLabel was renamed from rankLabel.',
                            'function rankTagLabel({',
                        ],
                        removed: [
                            'function rankLabel({',
                        ],
                    },
                    leftover: [
                        '-// REVIEW NOTE: rankTagLabel was renamed from rankLabel.',
                    ],
                },
            );
            assert.matches(
                readCommitBody(repo, 'HEAD~1'),
                /Every line here only reads normalizeTagLabel; where it is declared is not part of this commit\./,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('does not treat a swap to an identifier that already exists elsewhere as a rename', async () => {
        const {repo, reviewBase} = createRepoWithBase({
            'src/fonts.ts': "export const themeFont = {h2: 'h2', smallBody: 'small'};\n",
            'src/card.ts':
                "import {themeFont} from './fonts.js';\nexport const style = `${themeFont.h2}`;\n",
            'src/other.ts': 'export const recipeEndpoint = 1;\nexport const recipeStepIds = 2;\n',
            'src/use.ts':
                "import {recipeEndpoint} from './other.js';\nexport const use = [recipeEndpoint];\n",
        });
        try {
            repo.write({
                'src/card.ts':
                    "import {themeFont} from './fonts.js';\nexport const style = `${themeFont.smallBody}`;\n",
                'src/use.ts':
                    "import {recipeStepIds} from './other.js';\nexport const use = [recipeStepIds];\n",
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('commits a renamed state property even when an unchanged file the change does not import already has one by the new name', async () => {
        const builderBefore = `import {DebouncedValue} from './debounced.js';

export const RecipeFormBuilder = defineElement({
    stateInitStatic: {
        pendingDraft: undefined as PendingDraft | undefined,
    },
    render({state, updateState}) {
        state.recipe.update({
            pendingDraft: state.pendingDraft,
        });

        return html\`\${state.pendingDraft ? 'saving' : 'idle'}\`;
    },
});
`;
        const {repo, reviewBase} = createRepoWithBase({
            'src/debounced.ts': 'export class DebouncedValue {}\n',
            'src/builder.element.ts': builderBefore,
            'src/other-element.ts': `export const MealPlanner = defineElement({
    stateInitStatic: {
        pendingEdit: undefined as PendingEdit | undefined,
    },
});
`,
        });
        try {
            repo.write({
                'src/builder.element.ts': builderBefore.replaceAll('pendingDraft', 'pendingEdit'),
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    staged: repo.stagedFiles(),
                },
                {
                    log: [
                        'Rename pendingDraft to pendingEdit',
                        'base',
                    ],
                    staged: [],
                },
            );
            assert.hasValue(
                repo.git.run([
                    'show',
                    'HEAD:src/builder.element.ts',
                ]),
                "        return html`${state.pendingEdit ? 'saving' : 'idle'}`;",
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits a local variable rename across files even when an unchanged file uses the old word for something else', async () => {
        function createReserveBefore(indent: string) {
            return `${indent}const reserved = await reserveTable({
${indent}    client: context.client,
${indent}    recipeId: cookbook.id,
${indent}});

${indent}if (!reserved) {
${indent}    return conflict();
${indent}}
`;
        }
        function createReserveAfter(indent: string) {
            return createReserveBefore(indent).replaceAll('reserved', 'reservationId');
        }
        const {repo, reviewBase} = createRepoWithBase({
            'src/a.endpoint.ts': `export async function a() {\n${createReserveBefore('    ')}}\n`,
            'src/b.endpoint.ts': `export async function b() {\n    if (ready) {\n${createReserveBefore('        ')}    }\n}\n`,
            'src/unrelated.ts':
                'export function isReserved(row: {reserved: boolean}) {\n    const reserved = row.reserved;\n    return reserved;\n}\n',
        });
        try {
            repo.write({
                'src/a.endpoint.ts': `export async function a() {\n${createReserveAfter('    ')}}\n`,
                'src/b.endpoint.ts': `export async function b() {\n    if (ready) {\n${createReserveAfter('        ')}    }\n}\n`,
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    staged: repo.stagedFiles(),
                    leftover: readChangedLines(repo),
                },
                {
                    log: [
                        'Rename reserved to reservationId',
                        'base',
                    ],
                    staged: [],
                    leftover: [
                        '-    // REVIEW NOTE: reservationId was renamed from reserved.',
                    ],
                },
            );
            assert.matches(readCommitBody(repo), /^4 lines across 2 files\.$/m);
            assert.hasValue(
                repo.git.run([
                    'show',
                    'HEAD:src/a.endpoint.ts',
                ]),
                '    // REVIEW NOTE: reservationId was renamed from reserved.\n    const reservationId = await reserveTable({',
            );
            assert.hasValue(
                repo.git.run([
                    'show',
                    'HEAD:src/unrelated.ts',
                ]),
                'const reserved = row.reserved;',
            );
        } finally {
            repo.cleanup();
        }
    });

    it('does not treat a changed string literal as a rename', async () => {
        const {repo, reviewBase} = createRepoWithBase({
            'src/access-rule.ts':
                "const rule = {\n    label: 'RecipeReadAccess',\n    mode: 'allow',\n};\n",
        });
        try {
            repo.write({
                'src/access-rule.ts':
                    "const rule = {\n    label: 'RecipeWriteAccess',\n    mode: 'allow',\n};\n",
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('does not treat a new variable alongside the old one as a rename', async () => {
        const {repo, reviewBase} = createRepoWithBase({
            'src/a.ts': 'const total = sum(items);\nreport(total);\n',
        });
        try {
            repo.write({
                'src/a.ts':
                    'const subtotal = sum(items);\nconst total = subtotal + tax;\nreport(total);\n',
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('carries no note when every renamed line only reads the name through a member chain', async () => {
        const {repo, reviewBase} = createRepoWithBase({
            'src/en.ts': `export const en = {
    LoanDesk: {
        archivedReturnedAtHeader: 'Returned At',
    },
};
`,
            'src/table.element.ts': `export function renderColumns(textClient: TextClient) {
    return [
        {
            key: 'returnedAt',
            content:
                textClient.get.LoanDesk
                    .archivedReturnedAtHeader,
        },
    ];
}
`,
        });
        try {
            repo.write({
                'src/en.ts': `export const en = {
    LoanDesk: {
        returnedAtHeader: 'Returned At',
    },
};
`,
            });
            repo.commitAll('Commit earlier change');
            repo.write({
                'src/table.element.ts': `export function renderColumns(textClient: TextClient) {
    return [
        {
            key: 'returnedAt',
            content:
                textClient.get.LoanDesk
                    .returnedAtHeader,
        },
    ];
}
`,
            });
            const before = repo.snapshotWorkingTree();

            await runRenames({
                repo,
                /** The review base stays at the first commit while the earlier change sits above it. */
                reviewBase: repo.git
                    .run([
                        'rev-parse',
                        'HEAD~1',
                    ])
                    .trim(),
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    workingTree: repo.snapshotWorkingTree(),
                    commit: repo.commitLines('HEAD', 'src/table.element.ts'),
                },
                {
                    log: [
                        'Rename archivedReturnedAtHeader to returnedAtHeader',
                        'Commit earlier change',
                        'base',
                    ],
                    workingTree: before,
                    commit: {
                        added: [
                            '                    .returnedAtHeader,',
                        ],
                        removed: [
                            '                    .archivedReturnedAtHeader,',
                        ],
                    },
                },
            );
            assert.matches(
                readCommitBody(repo),
                /Every line here only reads returnedAtHeader; where it is declared is not part of this commit\./,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('notes the object key when the renamed property is declared among the renamed lines', async () => {
        const {repo, reviewBase} = createRepoWithBase({
            'src/table.ts': `export const headers = {
    archivedReturnedAtHeader: 'Returned At',
};

export const used = headers.archivedReturnedAtHeader;
`,
        });
        try {
            repo.write({
                'src/table.ts': `export const headers = {
    returnedAtHeader: 'Returned At',
};

export const used = headers.returnedAtHeader;
`,
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(repo.commitLines('HEAD', 'src/table.ts').added, [
                '    // REVIEW NOTE: returnedAtHeader was renamed from archivedReturnedAtHeader.',
                "    returnedAtHeader: 'Returned At',",
                'export const used = headers.returnedAtHeader;',
            ]);
            assert.mismatches(readCommitBody(repo), /only reads/);
        } finally {
            repo.cleanup();
        }
    });

    it('renames the base line in place when the renamed line also moved inside one hunk', async () => {
        const reviewedOnBefore = `export const reviewedOn = html\`
    <\${BookReviewDialog}
        \${listen(BookReviewDialog.events.ratingChange, (event) => {
            updateReviewedOn(event.detail);
        })}
        \${listen(BookReviewDialog.events.closed, () => closeDialog())}
    ></\${BookReviewDialog}>
\`;
`;
        const {repo, reviewBase} = createRepoWithBase({
            'src/reviewed-on.element.ts': reviewedOnBefore,
        });
        try {
            repo.write({
                'src/reviewed-on.element.ts': `export const reviewedOn = html\`
    <\${BookReviewDialog}
        \${listen(BookReviewDialog.events.closed, () => closeDialogAndReset())}
                  \${listen(BookReviewDialog.events.ratingSaved, (event) => {
            updateReviewedOn(event.detail, true);
        })}
    ></\${BookReviewDialog}>
\`;
`,
            });
            const before = repo.snapshotWorkingTree();

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: repo.git.run([
                        'show',
                        'HEAD:src/reviewed-on.element.ts',
                    ]),
                    commit: repo.commitLines('HEAD', 'src/reviewed-on.element.ts'),
                    workingTree: repo.snapshotWorkingTree(),
                    staged: repo.stagedFiles(),
                },
                {
                    log: [
                        'Rename ratingChange to ratingSaved',
                        'base',
                    ],
                    committed: reviewedOnBefore.replace('ratingChange', 'ratingSaved'),
                    commit: {
                        added: [
                            '        ${listen(BookReviewDialog.events.ratingSaved, (event) => {',
                        ],
                        removed: [
                            '        ${listen(BookReviewDialog.events.ratingChange, (event) => {',
                        ],
                    },
                    workingTree: before,
                    staged: [],
                },
            );
            assert.matches(readCommitBody(repo), /Every line here only reads ratingSaved/);
        } finally {
            repo.cleanup();
        }
    });

    it('keeps the base indentation when the renamed line was also re-indented', async () => {
        const {repo, reviewBase} = createRepoWithBase({
            'src/loans.ts': `export function render() {
    return renderRow(archivedReturnedAt);
}
`,
        });
        try {
            repo.write({
                'src/loans.ts': `export function render() {
        return renderRow(returnedAt);
}
`,
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    added: repo.commitLines('HEAD', 'src/loans.ts').added,
                    leftover: readChangedLines(repo, 'src/loans.ts'),
                },
                {
                    log: [
                        'Rename archivedReturnedAt to returnedAt',
                        'base',
                    ],
                    added: [
                        '    // REVIEW NOTE: returnedAt was renamed from archivedReturnedAt.',
                        '    return renderRow(returnedAt);',
                    ],
                    leftover: [
                        '-    // REVIEW NOTE: returnedAt was renamed from archivedReturnedAt.',
                        '-    return renderRow(returnedAt);',
                        '+        return renderRow(returnedAt);',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits a rename whose old name is gone from every changed file, declaration included', async () => {
        const {repo, reviewBase} = createShelfRepo();
        try {
            repo.write({
                [shelfResponsePath]: toDetails(shelfResponseBefore),
                [shelfIndexPath]: toDetails(repo.read(shelfIndexPath) || ''),
                [shelfPagePath]: toDetails(shelfPageBefore),
                [bookCardPath]: toDetails(bookCardBefore),
            });
            const before = repo.snapshotWorkingTree();

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    workingTree: repo.snapshotWorkingTree(),
                    staged: repo.stagedFiles(),
                    leftover: readChangedLines(repo),
                },
                {
                    log: [
                        'Rename ShelfListResponse to ShelfDetailsResponse',
                        'base',
                    ],
                    workingTree: before,
                    staged: [],
                    leftover: [
                        '-// REVIEW NOTE: ShelfDetailsResponse was renamed from ShelfListResponse.',
                    ],
                },
            );
            assert.matches(readCommitBody(repo), /^7 lines across 4 files\.$/m);
            assert.strictEquals(
                repo.git
                    .run([
                        'show',
                        `HEAD:${shelfResponsePath}`,
                    ])
                    .startsWith(
                        '// REVIEW NOTE: ShelfDetailsResponse was renamed from ShelfListResponse.\nexport type ShelfDetailsResponse = ReadonlyArray<{',
                    ),
                true,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits the renamed uses when the old name stays only at its own export beside the new one', async () => {
        const {repo, reviewBase} = createShelfRepo();
        try {
            repo.write({
                [shelfResponsePath]: shelfResponseWithDetails,
                [shelfIndexPath]:
                    "export type {\n    ShelfDetailsResponse,\n    ShelfListResponse,\n} from './data/shelf-list-response.js';\n",
                [shelfPagePath]: toDetails(shelfPageBefore),
                [bookCardPath]: toDetails(bookCardBefore),
            });
            const before = repo.snapshotWorkingTree();

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    workingTree: repo.snapshotWorkingTree(),
                    staged: repo.stagedFiles(),
                    stillChanged: repo.git
                        .run([
                            'diff',
                            '--name-only',
                        ])
                        .split('\n')
                        .filter(Boolean),
                },
                {
                    log: [
                        'Rename ShelfListResponse to ShelfDetailsResponse',
                        'base',
                    ],
                    workingTree: before,
                    staged: [],
                    stillChanged: [
                        shelfResponsePath,
                        shelfIndexPath,
                    ],
                },
            );
            assert.matches(readCommitBody(repo), /^5 lines across 2 files\./m);
            assert.matches(
                readCommitBody(repo),
                /Every line here only reads ShelfDetailsResponse; where it is declared is not part of this commit\./,
            );
            assert.hasValue(
                repo.git.run([
                    'show',
                    `HEAD:${shelfPagePath}`,
                ]),
                "    selectedBook: ArrayElement<ArrayElement<ShelfDetailsResponse>['books']>;",
            );
        } finally {
            repo.cleanup();
        }
    });

    it('does not commit a rename when a changed file still reads the old name outside its export', async () => {
        const {repo, reviewBase} = createShelfRepo();
        try {
            repo.write({
                [shelfResponsePath]: shelfResponseWithDetails,
                [shelfPagePath]: toDetails(shelfPageBefore),
                [bookCardPath]: `import {
    type ShelfDetailsResponse,
    type ShelfListResponse,
} from '@catalog/common/src/data/shelf-list-response.js';

export function bookCount(shelves: ShelfDetailsResponse): number {
    return shelves.reduce((count, shelf) => count + shelf.books.length, 0);
}

export function shelfCount(shelves: ShelfListResponse): number {
    return shelves.length;
}
`,
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a line that renamed the old name and changed something else beside it for review', async () => {
        const {repo, reviewBase} = createShelfRepo();
        try {
            repo.write({
                [shelfResponsePath]: shelfResponseWithDetails,
                [shelfPagePath]: toDetails(shelfPageBefore).replace(
                    "['books']>;",
                    "['books']> | undefined;",
                ),
                [bookCardPath]: toDetails(bookCardBefore),
            });
            const before = repo.snapshotWorkingTree();

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    workingTree: repo.snapshotWorkingTree(),
                    staged: repo.stagedFiles(),
                    shelfPageLeftover: readChangedLines(repo, shelfPagePath),
                    bookCardLeftover: readChangedLines(repo, bookCardPath),
                },
                {
                    log: [
                        'Rename ShelfListResponse to ShelfDetailsResponse',
                        'base',
                    ],
                    workingTree: before,
                    staged: [],
                    shelfPageLeftover: [
                        "-    selectedBook: ArrayElement<ArrayElement<ShelfListResponse>['books']>;",
                        "+    selectedBook: ArrayElement<ArrayElement<ShelfDetailsResponse>['books']> | undefined;",
                    ],
                    bookCardLeftover: [],
                },
            );
            assert.matches(
                readCommitBody(repo),
                /^4 lines across 2 files\. 1 other line mentioning ShelfListResponse also changed shape and is left for review\./m,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('renames inside template interpolations, including nested braces and nested templates', async () => {
        const {repo, reviewBase} = createRepoWithBase({
            'src/view.ts': [
                'const count = 1;',
                'export const view = html`${list.map((item) => ({id: item.id}))} and ${count}`;',
                'export const nested = html`${`x`} ${count}`;',
                '',
            ].join('\n'),
        });
        try {
            repo.write({
                'src/view.ts': [
                    'const total = 1;',
                    'export const view = html`${list.map((item) => ({id: item.id}))} and ${total}`;',
                    'export const nested = html`${`x`} ${total}`;',
                    '',
                ].join('\n'),
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    leftover: readChangedLines(repo),
                },
                {
                    log: [
                        'Rename count to total',
                        'base',
                    ],
                    leftover: [
                        '-// REVIEW NOTE: total was renamed from count.',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('skips untracked files, reads an unterminated export list, and counts several mixed lines', async () => {
        const {repo, reviewBase} = createRepoWithBase({
            'src/shared.ts':
                'const first = old + 1;\nconst second = old + 2;\nexport {\n    one,\n    old\n}\n',
        });
        try {
            repo.write({
                'src/shared.ts':
                    'const first = fresh * 2;\nconst second = fresh * 3;\nexport {\n    one,\n    fresh\n}\n',
                'src/untracked.ts': 'export const untracked = 1;\n',
            });

            await runRenames({
                repo,
                reviewBase,
            });

            assert.deepEquals(
                {
                    log: repo.log(),
                    body: readCommitBody(repo),
                },
                {
                    log: [
                        'Rename old to fresh',
                        'base',
                    ],
                    body: '1 line across 1 file. 2 other lines mentioning old also changed shape and are left for review. Every line here only reads fresh; where it is declared is not part of this commit.',
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});
