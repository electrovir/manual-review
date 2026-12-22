import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo, type TestRepo} from '../../git/test-repo.mock.js';
import {toChangedLines} from '../factories/staged-diff.mock.js';
import {runRules} from '../run-rules.js';
import {movedDeclarationsRule, stageMovedDeclarations} from './moved-declarations.js';
import {renamesRule} from './renames.js';

function gitOutput(repo: TestRepo, args: ReadonlyArray<string>) {
    return repo.git.run(args).trim();
}

/** Runs the rule and renders its result the way the old script printed it. */
function runMovedDeclarations(repo: TestRepo) {
    const {report, likelyExtractions, leftAlonePaths} = stageMovedDeclarations({
        git: repo.git,
        excludePathspecs: [],
    });
    const output = [
        report.length
            ? `Moved declarations:\n${report.join('\n')}`
            : 'No moved declarations found.',
        ...(likelyExtractions.length
            ? [
                  `\nLikely extractions with edits (left for review, not committed):\n${likelyExtractions.join('\n')}`,
              ]
            : []),
        ...(report.length && leftAlonePaths.length
            ? [`\nLeft alone:\n${leftAlonePaths.join('\n')}`]
            : []),
    ].join('\n');
    return {
        status: 0,
        output,
    };
}

/** The notes the rule returns for the repo's uncommitted changes. */
async function runMovedDeclarationsRule(repo: TestRepo) {
    return await movedDeclarationsRule.run({
        git: repo.git,
        reviewBase: repo.git.headSha(),
        excludePathspecs: [],
    });
}

async function runRenames(repo: TestRepo) {
    await renamesRule.run({
        git: repo.git,
        reviewBase: repo.git.headSha(),
        excludePathspecs: [],
    });
    return {
        status: 0,
        output: '',
    };
}

const plateSizesBefore = `import {MealCourse} from '@recipes/common/src/meal-course.js';

export const defaultPlateSize = 'large-plate';

/** Plate sizes each course is served on. Main and dessert share the large plate. */
export const coursePlateSizes: Record<MealCourse, string> = {
    [MealCourse.Starter]: 'small-plate',
    [MealCourse.Main]: 'large-plate',
    [MealCourse.Dessert]: 'large-plate',
};

export const tableSeats = ['left', 'right'] as const;
`;

const plateSizesAfter = `import {MealCourse} from '@recipes/common/src/meal-course.js';

export const defaultPlateSize = 'large-plate';

export const tableSeats = ['left', 'right', 'head'] as const;
`;

const plateSizesNewFile = `/* eslint-disable max-len -- plate sizes are the entire content of this map. */

import {MealCourse} from '@recipes/common/src/meal-course.js';

/**
 * Plate sizes each course is served on. Main and dessert share the \`large-plate\` size.
 *
 * Lives here because the server reads it at runtime.
 */
export const coursePlateSizes: Record<MealCourse, string> = {
    [MealCourse.Starter]: 'small-plate',
    [MealCourse.Main]: 'large-plate',
    [MealCourse.Dessert]: 'large-plate',
};
`;

const layoutBefore = `import {typedMap} from '@augment-vir/common';
import {
    tableSeats,
    coursePlateSizes,
    defaultPlateSize,
} from '../config/plate-sizes.js';
import {labelConfig} from '../config/label-names.js';

export function createDiningLayout() {
    return typedMap([coursePlateSizes, defaultPlateSize, tableSeats, labelConfig]);
}
`;

const layoutAfter = `import {typedMap} from '@augment-vir/common';
import {coursePlateSizes} from '@recipes/server-shared/src/data/course-plate-sizes.js';
import {tableSeats, defaultPlateSize} from '../config/plate-sizes.js';
import {labelConfig} from '../config/label-names.js';

export function createDiningLayout() {
    const extra = 'new logic';
    return typedMap([coursePlateSizes, defaultPlateSize, tableSeats, labelConfig, extra]);
}
`;

describe('step-02-00-stage-moved-functions', () => {
    it('commits exactly the moved const, its import rewrites, and nothing else', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'packages/kitchen/src/config/plate-sizes.ts': plateSizesBefore,
                'packages/kitchen/src/dining-room/layout.ts': layoutBefore,
            });
            repo.commitAll('base');
            repo.write({
                'packages/kitchen/src/config/plate-sizes.ts': plateSizesAfter,
                'packages/kitchen/src/dining-room/layout.ts': layoutAfter,
                'packages/server-shared/src/data/course-plate-sizes.ts': plateSizesNewFile,
            });
            const before = repo.snapshotWorkingTree();
            const stashBefore = repo.stashCount();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /coursePlateSizes: packages\/kitchen\/src\/config\/plate-sizes\.ts -> packages\/server-shared\/src\/data\/course-plate-sizes\.ts/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.stagedFiles(), []);
            assert.strictEquals(repo.stashCount(), stashBefore);
            assert.deepEquals(repo.snapshotWorkingTree(), before);

            const plates = repo.commitLines('HEAD', 'packages/kitchen/src/config/plate-sizes.ts');
            assert.deepEquals(plates.added, []);
            assert.strictEquals(plates.removed.length, 6);
            assert.isTrue(
                plates.removed.some((line) => line.startsWith('export const coursePlateSizes')),
            );
            assert.isTrue(plates.removed.every((line) => !line.includes('tableSeats')));

            const destination = repo.commitLines(
                'HEAD',
                'packages/server-shared/src/data/course-plate-sizes.ts',
            );
            assert.isTrue(
                destination.added.some((line) => line.startsWith('export const coursePlateSizes')),
            );
            assert.isTrue(destination.added.every((line) => !line.includes('eslint-disable')));
            assert.isTrue(destination.added.every((line) => !line.startsWith('import ')));

            const network = repo.commitLines('HEAD', 'packages/kitchen/src/dining-room/layout.ts');
            assert.deepEquals(network.added, [
                "import {coursePlateSizes} from '@recipes/server-shared/src/data/course-plate-sizes.js';",
                "import {tableSeats, defaultPlateSize} from '../config/plate-sizes.js';",
            ]);
            assert.strictEquals(network.removed.length, 5);
            assert.isTrue(network.added.every((line) => !line.includes('new logic')));

            const remaining = gitOutput(repo, [
                'diff',
                '--name-only',
            ]).split('\n');
            assert.isTrue(remaining.includes('packages/kitchen/src/config/plate-sizes.ts'));
            assert.isTrue(remaining.includes('packages/kitchen/src/dining-room/layout.ts'));
            assert.isTrue(
                remaining.includes('packages/server-shared/src/data/course-plate-sizes.ts'),
            );
        } finally {
            repo.cleanup();
        }
    });

    it('moves an edited declaration as an exact copy of the old code and leaves the edit for review', () => {
        const repo = createTestRepo();
        try {
            const oldFunction = `function formatPlayedDate(date: string) {
    const parsed = parseDate(date);
    return parsed.toFormat('MM/dd/yyyy');
}
`;
            repo.write({
                'src/card.ts': `import {parseDate} from 'date-vir';

${oldFunction}
export const card = formatPlayedDate;
`,
                'src/dropdown.ts': `export const dropdown = 1;
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/card.ts': `import {formatPlayedDate} from './dropdown.js';

export const card = formatPlayedDate;
`,
                'src/dropdown.ts': `import {parseDate} from 'date-vir';

export function formatPlayedDate(date: string) {
    const parsed = parseDate(date);
    return parsed.toFormat('MM/dd/yyyy ZZZZ');
}

export const dropdown = 1;
`,
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /formatPlayedDate: src\/card\.ts -> src\/dropdown\.ts \(similarity 0\.9\d, import added; committed as an exact copy/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);

            const destination = repo.commitLines('HEAD', 'src/dropdown.ts');
            assert.isTrue(
                destination.added.includes('export function formatPlayedDate(date: string) {'),
            );
            assert.isTrue(destination.added.includes("    return parsed.toFormat('MM/dd/yyyy');"));
            assert.isTrue(destination.added.every((line) => !line.includes('ZZZZ')));

            const remaining = gitOutput(repo, [
                'diff',
                '--',
                'src/dropdown.ts',
            ]).split('\n');
            assert.isTrue(remaining.includes("-    return parsed.toFormat('MM/dd/yyyy');"));
            assert.isTrue(remaining.includes("+    return parsed.toFormat('MM/dd/yyyy ZZZZ');"));
            assert.strictEquals(
                gitOutput(repo, [
                    'diff',
                    '--ignore-blank-lines',
                    '--',
                    'src/card.ts',
                ]),
                '',
            );
        } finally {
            repo.cleanup();
        }
    });

    it('finds moves out of a file that was deleted entirely', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/config/plate-sizes.ts': plateSizesBefore,
                'src/use.ts':
                    "import {coursePlateSizes} from './config/plate-sizes.js';\nexport const use = coursePlateSizes;\n",
            });
            repo.commitAll('base');
            repo.remove(['src/config/plate-sizes.ts']);
            repo.write({
                'src/data/ip-ranges.ts': `import {MealCourse} from '@recipes/common/src/meal-course.js';

export const defaultPlateSize = 'large-plate';

export const coursePlateSizes: Record<MealCourse, string> = {
    [MealCourse.Starter]: 'small-plate',
    [MealCourse.Main]: 'large-plate',
    [MealCourse.Dessert]: 'large-plate',
};

export const brandNew = 1;
`,
                'src/use.ts':
                    "import {coursePlateSizes} from './data/ip-ranges.js';\nexport const use = coursePlateSizes;\n",
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /defaultPlateSize: src\/config\/plate-sizes\.ts -> src\/data\/ip-ranges\.ts/,
            );
            assert.matches(
                result.output,
                /coursePlateSizes: src\/config\/plate-sizes\.ts -> src\/data\/ip-ranges\.ts/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);
            const destination = repo.commitLines('HEAD', 'src/data/ip-ranges.ts');
            assert.isTrue(destination.added.every((line) => !line.includes('brandNew')));
            const use = repo.commitLines('HEAD', 'src/use.ts');
            assert.deepEquals(use.added, ["import {coursePlateSizes} from './data/ip-ranges.js';"]);
            assert.isTrue(repo.statusShort().includes(' D src/config/plate-sizes.ts'));
        } finally {
            repo.cleanup();
        }
    });

    it('finds a private (non-exported) const moved out of a deleted file', () => {
        const repo = createTestRepo();
        try {
            const privateConst = `/** Bake times shared by the oven modes. */
const ovenBakeTimes = {
    top: [
        '00:30',
        '01:00',
    ] as const,
    bottom: [
        '02:00',
        '03:00',
    ] as const,
};
`;
            repo.write({
                'src/config/plate-sizes.ts': `import {MealCourse} from '@recipes/common/src/meal-course.js';

${privateConst}
export const courseBakeTimes: Record<MealCourse, unknown> = {
    [MealCourse.Main]: ovenBakeTimes,
    [MealCourse.Dessert]: ovenBakeTimes,
};
`,
            });
            repo.commitAll('base');
            repo.remove(['src/config/plate-sizes.ts']);
            repo.write({
                'src/data/ip-ranges.ts': `import {MealCourse} from '@recipes/common/src/meal-course.js';

export const brandNew = 1;

${privateConst}
export const courseBakeTimes: Record<MealCourse, unknown> = {
    [MealCourse.Main]: ovenBakeTimes,
    [MealCourse.Dessert]: ovenBakeTimes,
};
`,
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /ovenBakeTimes: src\/config\/plate-sizes\.ts -> src\/data\/ip-ranges\.ts/,
            );
            assert.matches(
                result.output,
                /courseBakeTimes: src\/config\/plate-sizes\.ts -> src\/data\/ip-ranges\.ts/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);
            const destination = repo.commitLines('HEAD', 'src/data/ip-ranges.ts');
            assert.isTrue(destination.added.includes('const ovenBakeTimes = {'));
            assert.isTrue(destination.added.every((line) => !line.includes('brandNew')));
        } finally {
            repo.cleanup();
        }
    });

    it('keeps a declaration whole when its type annotation closes a brace before the value', () => {
        const repo = createTestRepo();
        const declaration = `export const courseBakeTimes: Record<
    MealCourse,
    {
        top: readonly string[];
    }
> = {
    [MealCourse.Starter]: {
        top: ['00:45'],
    },
    [MealCourse.Dessert]: {
        top: ['00:30'],
    },
};
`;
        repo.write({
            'src/config/plate-sizes.ts': `import {MealCourse} from '@recipes/common/src/meal-course.js';

${declaration}`,
        });
        repo.commitAll('base');
        repo.remove(['src/config/plate-sizes.ts']);
        repo.write({
            'src/data/ip-ranges.ts': `import {MealCourse} from '@recipes/common/src/meal-course.js';

export const brandNew = 1;

${declaration}`,
        });

        const result = runMovedDeclarations(repo);

        assert.strictEquals(result.status, 0, result.output);
        assert.matches(
            result.output,
            /courseBakeTimes: src\/config\/plate-sizes\.ts -> src\/data\/ip-ranges\.ts/,
        );
        const source = repo.commitLines('HEAD', 'src/config/plate-sizes.ts');
        assert.deepEquals(source.removed, [
            "import {MealCourse} from '@recipes/common/src/meal-course.js';",
            ...declaration.split('\n').filter(Boolean),
        ]);
        const destination = repo.commitLines('HEAD', 'src/data/ip-ranges.ts');
        assert.deepEquals(destination.added, [
            '// REVIEW NOTE: courseBakeTimes was moved from src/config/plate-sizes.ts. 0 locations use this const.',
            ...declaration.split('\n').filter(Boolean),
        ]);
    });

    const helperFile = `import {type AppState} from '@recipes/client-shared/src/data/app-state/app-state.js';
import {insertLocaleCode} from '@recipes/client-shared/src/data/app-state/locale-code.js';
import {buildUrl} from 'url-vir';

export function openRecipeCardInNewTab({
    appState,
    pathname,
}: Readonly<{
    appState: Readonly<AppState<void, true>>;
    pathname: string;
}>) {
    globalThis.open(
        insertLocaleCode(
            buildUrl(appState.apiClient.baseUrl, {
                pathname,
            }).href,
            appState.settingsStore.locale,
            appState.currentRoute,
        ),
        '_blank',
        'noopener',
    );
}
`;

    function callSiteFile({extra, body}: Readonly<{extra: string; body: string}>): string {
        return `${extra}import {fillPathParams} from '@rest-vir/api';
import {defineRecipeElement} from '../define-recipe-element.js';

export const RecipeTable = defineRecipeElement({
    render({inputs}) {
        function openShoppingList(recipe: Readonly<SavedRecipe>) {
            if (!recipe.shoppingListDocumentHash) {
                return;
            }

${body}        }
        return openShoppingList;
    },
});
`;
    }

    function inlineOpen(target: string) {
        return `            globalThis.open(
                insertLocaleCode(
                    buildUrl(inputs.appState.apiClient.baseUrl, {
                        pathname: fillPathParams(cardEndpoint, {
                            pathParams: {
                                entryId: recipe.cookbookEntryId,
                            },
                        }),
                    }).href,
                    inputs.appState.settingsStore.locale,
                    inputs.appState.currentRoute,
                ),
                '${target}',
                'noopener',
            );
`;
    }
    const helperCall = `            openRecipeCardInNewTab({
                appState: inputs.appState,
                pathname: fillPathParams(cardEndpoint, {
                    pathParams: {
                        entryId: recipe.cookbookEntryId,
                    },
                }),
            });
`;
    const oldImports = `import {insertLocaleCode} from '@recipes/client-shared/src/data/app-state/locale-code.js';
import {buildUrl} from 'url-vir';
`;
    const newImport = `import {openRecipeCardInNewTab} from '@recipes/client/src/data/open-recipe-card.js';
`;

    it('commits an extracted helper with the call sites whose removed code it reproduces exactly', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.element.ts': callSiteFile({
                    extra: oldImports,
                    body: inlineOpen('_blank'),
                }),
                'src/b.element.ts': callSiteFile({
                    extra: oldImports,
                    body: inlineOpen('_self'),
                }),
            });
            repo.commitAll('base');
            repo.write({
                'src/data/open-recipe-card.ts': helperFile,
                'src/a.element.ts': callSiteFile({
                    extra: newImport,
                    body: helperCall,
                }),
                'src/b.element.ts': callSiteFile({
                    extra: newImport,
                    body: helperCall,
                }),
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /openRecipeCardInNewTab: extracted into src\/data\/open-recipe-card\.ts, replaces 1 block in src\/a\.element\.ts/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);

            const helper = repo.commitLines('HEAD', 'src/data/open-recipe-card.ts');
            assert.deepEquals(
                helper.added,
                helperFile
                    .split('\n')
                    .filter(Boolean)
                    .flatMap((line) => {
                        return line.startsWith('export function openRecipeCardInNewTab')
                            ? [
                                  '// REVIEW NOTE: 2 locations use this function. Extracted from src/a.element.ts.',
                                  line,
                              ]
                            : [line];
                    }),
            );

            const a = repo.commitLines('HEAD', 'src/a.element.ts');
            assert.isTrue(a.added.includes(newImport.trim()));
            assert.isTrue(a.added.includes('            openRecipeCardInNewTab({'));
            assert.isTrue(a.removed.includes("import {buildUrl} from 'url-vir';"));
            assert.isTrue(a.removed.includes('            globalThis.open('));
            assert.strictEquals(
                gitOutput(repo, [
                    'diff',
                    '--',
                    'src/a.element.ts',
                ]),
                '',
            );

            assert.deepEquals(repo.commitLines('HEAD', 'src/b.element.ts'), {
                added: [],
                removed: [],
            });
            assert.isTrue(
                gitOutput(repo, [
                    'diff',
                    '--',
                    'src/b.element.ts',
                ]).includes("-                '_self',"),
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits an extracted expression whose inlined form equals the removed code, comments re-wrapped', () => {
        const repo = createTestRepo();
        try {
            const before = `import {defineShape, nullableShape} from 'object-shape-tester';

export const optionsEndpoint = defineRecipeEndpoint({
    path: '/options',
    responses: {
        [HttpStatus.Ok]: {
            responseData: defineShape({
                cookName: nullableShape(''),
                /**
                 * Ingredient names extracted from the recipe card,
                 * used to pre-fill the filters.
                 */
                mainIngredientName: nullableShape(''),
                steps: [
                    stepShape,
                ],
                isGenerating: false,
            }),
        },
    },
});

export const otherEndpoint = defineRecipeEndpoint({
    responses: {
        [HttpStatus.Ok]: {
            responseData: defineShape({
                cookName: nullableShape(''),
                isGenerating: true,
            }),
        },
    },
});
`;
            const after = `import {defineShape, nullableShape} from 'object-shape-tester';

export const optionsResponseShape = defineShape({
    cookName: nullableShape(''),
    /**
     * Ingredient names extracted from the recipe card, used to pre-fill the filters.
     */
    mainIngredientName: nullableShape(''),
    steps: [
        stepShape,
    ],
    isGenerating: false,
});

export type OptionsResponse = typeof optionsResponseShape.runtimeType;

export const optionsEndpoint = defineRecipeEndpoint({
    path: '/options',
    responses: {
        [HttpStatus.Ok]: {
            responseData: optionsResponseShape,
        },
    },
});

export const otherEndpoint = defineRecipeEndpoint({
    responses: {
        [HttpStatus.Ok]: {
            responseData: optionsResponseShape,
        },
    },
});
`;
            repo.write({
                'src/endpoints.ts': before,
            });
            repo.commitAll('base');
            repo.write({
                'src/endpoints.ts': after,
            });
            const snapshot = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /optionsResponseShape: extracted expression into src\/endpoints\.ts, inlined at 1 site in src\/endpoints\.ts/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), snapshot);

            const committed = repo.commitLines('HEAD', 'src/endpoints.ts');
            assert.isTrue(
                committed.added.includes('export const optionsResponseShape = defineShape({'),
            );
            assert.isTrue(
                committed.added.includes('            responseData: optionsResponseShape,'),
            );
            assert.isTrue(
                committed.removed.includes(
                    '                 * Ingredient names extracted from the recipe card,',
                ),
            );
            assert.isTrue(committed.added.every((line) => !line.includes('OptionsResponse =')));

            const remaining = gitOutput(repo, [
                'diff',
                '--',
                'src/endpoints.ts',
            ]);
            assert.isTrue(remaining.includes('+export type OptionsResponse'));
            assert.isTrue(remaining.includes('-                isGenerating: true,'));
        } finally {
            repo.cleanup();
        }
    });

    it('moves a local const closure into a new factory that returns it, leaving the factory edits for review', () => {
        const repo = createTestRepo();
        try {
            const streamBefore = `import {createForecastSession} from './session.js';

function createLoader({
    unitSystem,
    session,
    queryParams,
}: Readonly<{
    unitSystem: string | undefined;
    session: Session;
    queryParams: QueryParams;
}>) {
    if (!unitSystem) {
        return [];
    }

    const loadForecast: ForecastFetcher = async ({source, query}) => {
        const forecastResult = await createForecastSession(session, {
            sourceDefinition: source,
            request: queryParams.request,
        });

        return forecastResult.handle(query);
    };

    return createWidgets({
        unitSystem,
        fetchForecast: loadForecast,
    });
}
`;
            const streamAfter = `import {createForecastFetcher} from './forecast-fetcher.js';

function createLoader({
    unitSystem,
    session,
    queryParams,
}: Readonly<{
    unitSystem: string | undefined;
    session: Session;
    queryParams: QueryParams;
}>) {
    if (!unitSystem) {
        return [];
    }

    return createWidgets({
        unitSystem,
        fetchForecast: createForecastFetcher({
            session,
            queryParams,
        }),
    });
}
`;
            const invokerAfter = `import {createForecastSession} from './session.js';

export function createForecastFetcher({
    session,
    queryParams,
    stationOverride,
}: Readonly<{
    session: Session;
    queryParams: QueryParams;
    stationOverride?: Station | undefined;
}>): ForecastFetcher {
    return async ({source, query}) => {
        const forecastResult = await createForecastSession(session, {
            sourceDefinition: source,
            request: queryParams.request,
            stationOverride,
        });

        return forecastResult.handle(query);
    };
}
`;
            repo.write({
                'src/stream.ts': streamBefore,
            });
            repo.commitAll('base');
            repo.write({
                'src/stream.ts': streamAfter,
                'src/forecast-fetcher.ts': invokerAfter,
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /createForecastFetcher: returns local loadForecast moved from src\/stream\.ts into src\/forecast-fetcher\.ts; committed with the old code/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);

            assert.strictEquals(
                gitOutput(repo, [
                    'diff',
                    '--',
                    'src/stream.ts',
                ]),
                '',
            );
            assert.strictEquals(
                gitOutput(repo, [
                    'show',
                    'HEAD:src/forecast-fetcher.ts',
                ]),
                `import {createForecastSession} from './session.js';
// REVIEW NOTE: 1 location uses this function. Returns local loadForecast moved from src/stream.ts.
export function createForecastFetcher({
    session,
    queryParams,
    stationOverride,
}: Readonly<{
    session: Session;
    queryParams: QueryParams;
    stationOverride?: Station | undefined;
}>): ForecastFetcher {
    return async ({source, query}) => {
        const forecastResult = await createForecastSession(session, {
            sourceDefinition: source,
            request: queryParams.request,
        });

        return forecastResult.handle(query);
    };
}`,
            );
            assert.deepEquals(
                toChangedLines(
                    gitOutput(repo, [
                        'diff',
                        '--',
                        'src/forecast-fetcher.ts',
                    ]),
                ),
                [
                    '-// REVIEW NOTE: 1 location uses this function. Returns local loadForecast moved from src/stream.ts.',
                    '+            stationOverride,',
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a local const closure alone when the factory body reads a variable the old scope held but the call does not pass', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/stream.ts': `function createLoader({session, raw}: Readonly<{session: Session; raw: Raw}>) {
    const loadForecast: ForecastFetcher = async ({source}) => {
        raw.write(source);
        return session.handle(source);
    };

    return createWidgets({
        fetchForecast: loadForecast,
    });
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/stream.ts': `function createLoader({session, raw}: Readonly<{session: Session; raw: Raw}>) {
    return createWidgets({
        fetchForecast: createForecastFetcher({
            session,
        }),
    });
}
`,
                'src/forecast-fetcher.ts': `export function createForecastFetcher({session}: Readonly<{session: Session}>): ForecastFetcher {
    return async ({source}) => {
        raw.write(source);
        return session.handle(source);
    };
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.mismatches(result.output, /returns local loadForecast/);
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('moves a local callback function into a new helper with its old body, leaving the helper edits for review', () => {
        const repo = createTestRepo();
        try {
            const pageBefore = `import {routeTree} from '@recipes/common/src/routes/route-tree.js';
import {GoToRouteEvent} from '@recipes/client/src/ui/events/go-to-route.event.js';
import {html, listen} from 'element-vir';

export const RecipePage = defineRecipeElement({
    render({inputs, dispatch}) {
        function goToList() {
            dispatch(
                new GoToRouteEvent({
                    paths: routeTree.paths.children['saved-recipes'].fullPaths,
                }),
            );
        }

        return html\`
            <button class="back-button" \${listen('click', goToList)}></button>
        \`;
    },
});
`;
            const pageAfter = `import {navigateBack} from '@recipes/client/src/ui/elements/app/saved/back-navigation.js';
import {html, listen} from 'element-vir';

export const RecipePage = defineRecipeElement({
    render({inputs, dispatch}) {
        return html\`
            <button class="back-button" \${listen('click', () => {
                navigateBack({
                    appState: inputs.appState,
                    dispatch,
                });
            })}></button>
        \`;
    },
});
`;
            const helperAfter = `import {type AppState} from '@recipes/client-shared/src/data/app-state/app-state.js';
import {routeTree} from '@recipes/common/src/routes/route-tree.js';
import {GoToRouteEvent} from '@recipes/client/src/ui/events/go-to-route.event.js';
import {matchesRoute} from 'router-lib';

export function navigateBack({
    appState,
    dispatch,
}: Readonly<{
    appState: Readonly<AppState<void, true>>;
    dispatch: (event: InstanceType<typeof GoToRouteEvent>) => void;
}>) {
    if (appState.previousRoute && matchesRoute(appState.previousRoute, routeTree.paths.children.cookbook)) {
        globalThis.history.back();
    } else {
        dispatch(
            new GoToRouteEvent({
                paths: routeTree.paths.children['saved-recipes'].fullPaths,
            }),
        );
    }
}
`;
            repo.write({
                'packages/client/src/ui/elements/app/saved/page.element.ts': pageBefore,
            });
            repo.commitAll('base');
            repo.write({
                'packages/client/src/ui/elements/app/saved/page.element.ts': pageAfter,
                'packages/client/src/ui/elements/app/saved/back-navigation.ts': helperAfter,
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /navigateBack: extracted from local goToList in .*page\.element\.ts into .*back-navigation\.ts; committed with the old body/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);

            assert.strictEquals(
                gitOutput(repo, [
                    'diff',
                    '--',
                    'packages/client/src/ui/elements/app/saved/page.element.ts',
                ]),
                '',
            );

            const committedHelper = repo.git
                .run([
                    'show',
                    'HEAD:packages/client/src/ui/elements/app/saved/back-navigation.ts',
                ])
                .trim()
                .replace(/\n\n/g, '\n');
            assert.strictEquals(
                committedHelper,
                `import {type AppState} from '@recipes/client-shared/src/data/app-state/app-state.js';
import {routeTree} from '@recipes/common/src/routes/route-tree.js';
import {GoToRouteEvent} from '@recipes/client/src/ui/events/go-to-route.event.js';
// REVIEW NOTE: 1 location uses this function. Extracted from local goToList in packages/client/src/ui/elements/app/saved/page.element.ts.
export function navigateBack({
    appState,
    dispatch,
}: Readonly<{
    appState: Readonly<AppState<void, true>>;
    dispatch: (event: InstanceType<typeof GoToRouteEvent>) => void;
}>) {
    dispatch(
        new GoToRouteEvent({
            paths: routeTree.paths.children['saved-recipes'].fullPaths,
        }),
    );
}`,
            );

            const remaining = gitOutput(repo, [
                'diff',
                '--',
                'packages/client/src/ui/elements/app/saved/back-navigation.ts',
            ]);
            assert.isTrue(remaining.includes('+        globalThis.history.back();'));
            assert.isTrue(remaining.includes("+import {matchesRoute} from 'router-lib';"));
            assert.isTrue(remaining.includes('-    dispatch('));
        } finally {
            repo.cleanup();
        }
    });

    it('commits a template block pulled into a local const as declared plus interpolated at the old spot, leaving its relocation for review', () => {
        const repo = createTestRepo();
        try {
            function block(indent: string) {
                return [
                    `${indent}\${isExpanded`,
                    `${indent}    ? html\``,
                    `${indent}          <div class="options">`,
                    `${indent}              \${inputs.steps.map((step) => {`,
                    `${indent}                  return html\`<button>\${step.name}</button>\`;`,
                    `${indent}              })}`,
                    `${indent}          </div>`,
                    `${indent}      \``,
                    `${indent}    : nothing}`,
                ];
            }
            const before = `export const RecipeDropdown = defineRecipeElement({
    render({inputs, state}) {
        const isExpanded = state.isExpanded;

        return html\`
            <div class="dropdown">
                <div class="header">
                    <span>\${inputs.label}</span>
${block('                    ').join('\n')}
                </div>
                <footer></footer>
            </div>
        \`;
    },
});
`;
            const after = `export const RecipeDropdown = defineRecipeElement({
    render({inputs, state}) {
        const isExpanded = state.isExpanded;

        const optionsTemplate = isExpanded
            ? html\`
                  <div class="options">
                      \${inputs.steps.map((step) => {
                          return html\`<button>\${step.name}</button>\`;
                      })}
                  </div>
              \`
            : nothing;

        return html\`
            <div class="dropdown">
                <div class="header">
                    <span>\${inputs.label}</span>
                </div>
                \${optionsTemplate}
                <footer></footer>
            </div>
        \`;
    },
});
`;
            repo.write({
                'src/dropdown.element.ts': before,
            });
            repo.commitAll('base');
            repo.write({
                'src/dropdown.element.ts': after,
            });
            const snapshot = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /optionsTemplate: local const extracted in src\/dropdown\.element\.ts/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), snapshot);

            const committed = gitOutput(repo, [
                'show',
                'HEAD:src/dropdown.element.ts',
            ]).split('\n');
            assert.isTrue(committed.includes('        const optionsTemplate = isExpanded'));
            assert.isTrue(committed.includes('                    ${optionsTemplate}'));
            assert.isTrue(committed.every((line) => !line.includes('${isExpanded')));
            assert.isTrue(
                committed.indexOf('                    ${optionsTemplate}') <
                    committed.indexOf('                </div>'),
            );

            const diff = gitOutput(repo, [
                'diff',
                '--',
                'src/dropdown.element.ts',
            ]).split('\n');
            assert.isTrue(diff.includes('-                    ${optionsTemplate}'));
            assert.isTrue(diff.includes('+                ${optionsTemplate}'));
            assert.isTrue(
                toChangedLines(diff.join('\n')).every(
                    (line) => !line.includes('<div class="options">'),
                ),
            );
            assert.isTrue(diff.includes('-        // REVIEW NOTE: 1 location uses this const.'));
        } finally {
            repo.cleanup();
        }
    });

    it('commits an async fetch body replaced by `return helper(...)` with the enclosing async dropped', () => {
        const repo = createTestRepo();
        try {
            const utilBefore = `import {raiseRequestFailure} from '@recipes/client-shared/src/data/raise-request-failure.js';

export function other() {
    return 1;
}
`;
            const utilAfter = `import {raiseRequestFailure} from '@recipes/client-shared/src/data/raise-request-failure.js';
import {pantryOptionsEndpoint} from '@recipes/common/src/api/endpoints/pantry-report.endpoints.js';

export function other() {
    return 1;
}

export async function fetchPantryOptions({
    apiClient,
    entryId,
}: {
    apiClient: Readonly<AppState<void, true>>['apiClient'];
    entryId: CookbookEntry['id'];
}): Promise<PantryOptionsResponse> {
    const result = await apiClient.fetch(pantryOptionsEndpoint).POST({
        query: {
            entryId,
        },
    });

    if (!result.Ok) {
        raiseRequestFailure(result.failure.status, result.failure.body);
    }

    return result.Ok.body;
}
`;
            const stepBefore = `import {raiseRequestFailure} from '@recipes/client-shared/src/data/raise-request-failure.js';
import {pantryOptionsEndpoint} from '@recipes/common/src/api/endpoints/pantry-report.endpoints.js';
import {other} from './pantry-options-util.js';

export const RecipeStep = defineRecipeElement({
    render({inputs}) {
        const options = new LoadingProp({
            async updateCallback(entryId: CookbookEntry['id']) {
                const result = await inputs.appState.apiClient
                    .fetch(pantryOptionsEndpoint)
                    .POST({
                        query: {
                            entryId,
                        },
                    });

                if (!result.Ok) {
                    raiseRequestFailure(
                        result.failure.status,
                        result.failure.body,
                    );
                }

                return result.Ok.body;
            },
        });
        return [options, other()];
    },
});
`;
            const stepAfter = `import {fetchPantryOptions, other} from './pantry-options-util.js';

export const RecipeStep = defineRecipeElement({
    render({inputs}) {
        const options = new LoadingProp({
            updateCallback(entryId: CookbookEntry['id']) {
                return fetchPantryOptions({
                    apiClient: inputs.appState.apiClient,
                    entryId,
                });
            },
        });
        return [options, other()];
    },
});
`;
            repo.write({
                'src/pantry-options-util.ts': utilBefore,
                'src/recipe-pantry-options-step.element.ts': stepBefore,
            });
            repo.commitAll('base');
            repo.write({
                'src/pantry-options-util.ts': utilAfter,
                'src/recipe-pantry-options-step.element.ts': stepAfter,
            });
            const snapshot = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /fetchPantryOptions: extracted into src\/pantry-options-util\.ts, replaces 1 block in src\/recipe-pantry-options-step\.element\.ts/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), snapshot);
            assert.strictEquals(
                gitOutput(repo, [
                    'diff',
                    '--',
                    'src/recipe-pantry-options-step.element.ts',
                ]),
                '',
            );
            assert.deepEquals(
                toChangedLines(
                    gitOutput(repo, [
                        'diff',
                        '--ignore-blank-lines',
                        '--',
                        'src/pantry-options-util.ts',
                    ]),
                ),
                [
                    '-// REVIEW NOTE: 1 location uses this function. Extracted from src/recipe-pantry-options-step.element.ts.',
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits an extracted constant together with the use sites that now reference it', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'packages/kitchen/src/dining-room/feeds/menu-feed.ts': `import {labelConfig} from '../../config/label-names.js';

export function createMenuFeed() {
    return {
        parameters: {
            'schedule.day.type': 'date',
            'schedule.day.format': 'yyyy/MM/dd',
            'schedule.day.range': '2024/01/01,NOW',
        },
        name: labelConfig.env.feed,
    };
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'packages/server-shared/src/scheduler/menu-feed-config.ts': `import {defineShape} from 'object-shape-tester';

/**
 * Luxon format of the access-log table's \`day\` partition.
 */
export const menuDateFolderFormat = 'yyyy/MM/dd';

export const menuFeedConfigShape = defineShape({
    database: '',
});
`,
                'packages/kitchen/src/dining-room/feeds/menu-feed.ts': `import {menuDateFolderFormat} from '@recipes/server-shared/src/scheduler/menu-feed-config.js';
import {labelConfig} from '../../config/label-names.js';

export function createMenuFeed() {
    return {
        parameters: {
            'schedule.day.type': 'date',
            'schedule.day.format': menuDateFolderFormat,
            'schedule.day.range': '2024/01/01,NOW',
            'schedule.day.interval': '1',
        },
        name: labelConfig.env.feed,
    };
}
`,
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /menuDateFolderFormat: extracted 'yyyy\/MM\/dd' into packages\/server-shared\/src\/scheduler\/menu-feed-config\.ts \(1 use site in packages\/kitchen\/src\/dining-room\/feeds\/menu-feed\.ts\)/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);

            const config = repo.commitLines(
                'HEAD',
                'packages/server-shared/src/scheduler/menu-feed-config.ts',
            );
            assert.deepEquals(config.added, [
                '// REVIEW NOTE: 1 location uses this const. Extracted from packages/kitchen/src/dining-room/feeds/menu-feed.ts.',
                '/**',
                " * Luxon format of the access-log table's `day` partition.",
                ' */',
                "export const menuDateFolderFormat = 'yyyy/MM/dd';",
            ]);

            const feed = repo.commitLines(
                'HEAD',
                'packages/kitchen/src/dining-room/feeds/menu-feed.ts',
            );
            assert.deepEquals(feed.removed, [
                "            'schedule.day.format': 'yyyy/MM/dd',",
            ]);
            assert.deepEquals(feed.added, [
                "import {menuDateFolderFormat} from '@recipes/server-shared/src/scheduler/menu-feed-config.js';",
                "            'schedule.day.format': menuDateFolderFormat,",
            ]);
            const leftover = gitOutput(repo, [
                'diff',
                '--',
                'packages/kitchen/src/dining-room/feeds/menu-feed.ts',
            ]);
            assert.matches(leftover, /schedule\.day\.interval/);
        } finally {
            repo.cleanup();
        }
    });

    it('reports, but does not commit, a function carved out of another one and edited', async () => {
        const repo = createTestRepo();
        try {
            const sharedTail = `    const kitchenId = defaultShelfConfig.main.kitchenId;
    const rules = [
        {
            label: 'PantryShelfAccess',
            allowance: 'Allow',
            tasks: ['pantry:OpenDrawer', 'pantry:GetShelf'],
            targets: [pantry.shelf],
        },
        {
            label: 'SpiceRackAccess',
            allowance: 'Allow',
            tasks: ['spice:GetJar', 'spice:GetRack'],
            targets: [kitchenId],
        },
    ];
`;
            repo.write({
                'src/menu-feed.ts': `export function createMenuFeed(sousChef: Cook) {
    const pantry = makePantry();
${sharedTail}    new ShelfPolicy(labelConfig.cookShelfPolicy, {cook: sousChef.id, rules});
    return {pantry};
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/menu-feed.ts': `export function createMenuFeed(sousChef: Cook) {
    const pantry = makePantry();
    attachShelfPolicy({policyName: labelConfig.cookShelfPolicy, cook: sousChef, pantry});
    return {pantry};
}

export function attachShelfPolicy({policyName, cook, pantry}: ShelfPolicyParams) {
${sharedTail}    new ShelfPolicy(policyName, {cook: cook.id, rules});
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /No moved declarations found/);
            assert.matches(
                result.output,
                /Likely extractions with edits \(left for review, not committed\):\nattachShelfPolicy \(src\/menu-feed\.ts\) looks extracted from createMenuFeed \(src\/menu-feed\.ts\): \d+ of \d+ lines shared, \d+ changed/,
            );
            assert.deepEquals(repo.log(), ['base']);
            assert.deepEquals(await runMovedDeclarationsRule(repo), [
                'attachShelfPolicy (src/menu-feed.ts) looks extracted from createMenuFeed (src/menu-feed.ts): 10 of 12 lines shared, 2 changed',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('does nothing when the exported declaration is new or its body changed', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts':
                    "export const value = 1;\nexport function old() {\n    return 'x';\n}\n",
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': 'export const value = 1;\n',
                'src/b.ts':
                    "export function old() {\n    return 'changed a lot here';\n}\nexport function brandNew() {\n    return 2;\n}\n",
            });

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /No moved declarations found/);
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('is a no-op when run again after the move was committed', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': 'export const moved = 1;\n',
                'src/c.ts': "import {moved} from './a.js';\nexport const use = moved;\n",
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': '',
                'src/b.ts': 'export const moved = 1;\n',
                'src/c.ts': "import {moved} from './b.js';\nexport const use = moved;\n",
            });
            assert.strictEquals(runMovedDeclarations(repo).status, 0);
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);

            const again = runMovedDeclarations(repo);

            assert.matches(again.output, /No moved declarations found/);
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a de-duplicated helper alone when the surviving copy only gained export and a formatter wrap', () => {
        const repo = createTestRepo();
        try {
            const body =
                "    return result.status === 'rejected' ? extractErrorMessage(result.reason) : undefined;\n}\n";
            const localHelper =
                'function pickRejection(result: Readonly<PromiseSettledResult<unknown>>): string | undefined {\n';
            repo.write({
                'src/workflows.ts': `import {extractErrorMessage} from '@augment-vir/common';\n\n${localHelper}${body}`,
                'src/range-summary.ts': `import {extractErrorMessage} from '@augment-vir/common';\n\n${localHelper}${body}export const other = 1;\n`,
            });
            repo.commitAll('base');
            repo.write({
                'src/workflows.ts': `import {extractErrorMessage} from '@augment-vir/common';\n\nexport function pickRejection(\n    result: Readonly<PromiseSettledResult<unknown>>,\n): string | undefined {\n${body}`,
                'src/range-summary.ts':
                    "import {pickRejection} from './workflows.js';\n\nexport const other = 1;\n",
            });

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /No moved declarations found/);
            assert.deepEquals(repo.log(), ['base']);
            assert.deepEquals(repo.stagedFiles(), []);
        } finally {
            repo.cleanup();
        }
    });

    it('commits an object property hoisted into a local const, collapsed to shorthand', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/build.ts': `export function buildResponse(source: Source) {
    const ready = true;

    return {
        data: {
            tasks: source.rows
                ? source.rows.map((row) => {
                      return {id: row.id};
                  })
                : undefined,
            ready,
        },
    };
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/build.ts': `export function buildResponse(source: Source) {
    const ready = true;
    const tasks = source.rows
        ? source.rows.map((row) => {
              return {id: row.id};
          })
        : undefined;

    return {
        data: {
            tasks,
            ready,
        },
    };
}
`,
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /tasks: hoisted out of its use site in src\/build\.ts/);
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);
            assert.deepEquals(repo.stagedFiles(), []);

            const lines = repo.commitLines('HEAD', 'src/build.ts');
            assert.isTrue(lines.added.includes('    const tasks = source.rows'));
            assert.isTrue(lines.added.includes('            tasks,'));
            assert.isTrue(lines.added.includes('        : undefined;'));
            assert.deepEquals(lines.removed, [
                '            tasks: source.rows',
                '                ? source.rows.map((row) => {',
                '                      return {id: row.id};',
                '                  })',
                '                : undefined,',
            ]);
            assert.deepEquals(
                toChangedLines(
                    gitOutput(repo, [
                        'diff',
                        '--',
                        'src/build.ts',
                    ]),
                ),
                [
                    '-    // REVIEW NOTE: tasks was hoisted out of `tasks:` below. 1 location uses this const.',
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits a hoisted const whose name differs from the property key it replaced', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/build.ts': `export function buildResponse(source: Source) {
    return {
        stats: {
            totalFavorites:
                source.stats?.total_favorites ??
                source.metrics?.favorite_count ??
                0,
        },
    };
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/build.ts': `export function buildResponse(source: Source) {
    const favoriteCount =
        source.stats?.total_favorites ??
        source.metrics?.favorite_count ??
        0;

    return {
        stats: {
            totalFavorites: favoriteCount,
        },
    };
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            const lines = repo.commitLines('HEAD', 'src/build.ts');
            assert.isTrue(lines.added.includes('    const favoriteCount ='));
            assert.isTrue(lines.added.includes('            totalFavorites: favoriteCount,'));
            assert.isTrue(lines.added.includes('        0;'));
            assert.deepEquals(
                toChangedLines(
                    gitOutput(repo, [
                        'diff',
                        '--ignore-blank-lines',
                        '--',
                        'src/build.ts',
                    ]),
                ),
                [
                    '-    // REVIEW NOTE: favoriteCount was hoisted out of `totalFavorites:` below. 1 location uses this const.',
                ],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('commits the old expression when the hoisted const was also edited, leaving the edit for review', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/build.ts': `export function buildResponse(source: Source) {
    return {
        data: {
            label: source.name
                ? source.name.trim().toLowerCase()
                : 'unknown',
        },
    };
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/build.ts': `export function buildResponse(source: Source) {
    const label = source.name
        ? source.name.trim().toUpperCase()
        : 'unknown';

    return {
        data: {
            label,
        },
    };
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /label: hoisted out of its use site in src\/build\.ts \(similarity 0\.9\d; committed as an exact copy of the old expression, edits left for review\)/,
            );
            const lines = repo.commitLines('HEAD', 'src/build.ts');
            assert.isTrue(lines.added.includes('        ? source.name.trim().toLowerCase()'));
            assert.isTrue(lines.added.every((line) => !line.includes('toUpperCase')));

            const remaining = toChangedLines(
                gitOutput(repo, [
                    'diff',
                    '--',
                    'src/build.ts',
                ]),
            );
            assert.isTrue(remaining.includes('-        ? source.name.trim().toLowerCase()'));
            assert.isTrue(remaining.includes('+        ? source.name.trim().toUpperCase()'));
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a hoist alone when it would move the expression above a const it reads', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/build.ts': `export function buildResponse(source: Source) {
    const limit = source.limit ?? 10;

    return {
        data: {
            rows: source.rows
                ? source.rows.slice(0, limit)
                : undefined,
        },
    };
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/build.ts': `export function buildResponse(source: Source) {
    const rows = source.rows
        ? source.rows.slice(0, limit)
        : undefined;
    const limit = source.limit ?? 10;

    return {
        data: {
            rows,
        },
    };
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a hoisted expression that awaits alone, since hoisting runs it earlier', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/build.ts': `export async function buildResponse(source: Source) {
    return {
        data: {
            rows: source.rows
                ? await loadRows(source.rows)
                : undefined,
        },
    };
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/build.ts': `export async function buildResponse(source: Source) {
    const rows = source.rows
        ? await loadRows(source.rows)
        : undefined;

    return {
        data: {
            rows,
        },
    };
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('still commits a clean move when another file rebuilds to code that does not parse', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/stream.ts': `import {other} from './other.js';

export function run() {
    return summaryContent(other);
}

function summaryContent(value: string) {
    return {
        value,
    };
}
`,
                'src/caller.ts': 'export const caller = 1;\n',
                'src/block.ts': `export async function add(loan: Loan, client: Client) {
    const shelf = await client.find({
        where: {
            id: 'a',
        },
        select: {
            libraryId: true,
        },
    });

    await client.create({
        memberId: loan.memberId,
        shelf,
    });
    await client.log({
        memberId: loan.memberId,
    });
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/stream.ts': `import {other} from './other.js';
import {summaryContent} from './caller.js';

export function run() {
    return summaryContent(other);
}
`,
                'src/caller.ts': `export const caller = 1;

export function summaryContent(value: string) {
    return {
        value,
    };
}
`,
                'src/block.ts': `export async function add(loan: Loan, client: Client) {
    const memberId = loan.memberId;
    const shelves = await client.findMany({
        where: {
            libraryId: loan.libraryId,
        },
        select: {
            id: true,
            libraryId: true,
        },
    });

    await client.createMany({
        memberId,
        shelves,
    });
    await client.log({
        memberId,
    });
}
`,
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /Left alone:\nsrc\/block\.ts/);
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(
                gitOutput(repo, [
                    'show',
                    '--name-only',
                    '--format=',
                    'HEAD',
                ])
                    .split('\n')
                    .sort(),
                [
                    'src/caller.ts',
                    'src/stream.ts',
                ],
            );
            assert.deepEquals(repo.snapshotWorkingTree(), before);
            assert.deepEquals(await runMovedDeclarationsRule(repo), [
                'src/block.ts: left alone because its diff could not be isolated cleanly or its rebuilt code did not parse.',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('commits through runRules', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/card.ts': "export const cardTitle = 'card';\nexport const keep = 1;\n",
                'src/dropdown.ts': 'export const dropdown = 1;\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/card.ts': 'export const keep = 1;\n',
                'src/dropdown.ts': "export const cardTitle = 'card';\nexport const dropdown = 1;\n",
            });

            const result = await runRules({
                configPaths: [],
                alwaysReview: [],
                enabledOptInRules: [],
                ownedFiles: undefined,
                git: repo.git,
                reviewBase,
                ruleSets: [
                    {
                        name: 'test-set',
                        rules: [movedDeclarationsRule],
                    },
                ],
            });

            assert.deepEquals(
                {
                    ruleNames: result.ruleCommits.map((ruleCommit) => ruleCommit.ruleName),
                    log: repo.log(),
                },
                {
                    ruleNames: [movedDeclarationsRule.name],
                    log: [
                        'Commit moved functions and consts',
                        'base',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});

describe('step-02-00-stage-moved-functions with renames', () => {
    const streamBefore = `import {createForecastSession} from '../session/create-forecast-session.js';

type ForecastStreamParams = Pick<
    RouteHandlerParams,
    'request' | 'requestHeaders' | 'response' | 'server' | 'serverLogger'
>;

function createRadarPoller({
    session,
    queryParams,
}: Readonly<{
    session: Readonly<StationSession>;
    queryParams: Readonly<ForecastStreamParams>;
}>) {
    return async ({source, httpMethod}) => {
        const forecastResult = await createForecastSession(session, {
            sourceDefinition: source,
            method: httpMethod,
            request: queryParams.request,
            requestHeaders: queryParams.requestHeaders,
        });
        if (!forecastResult.session) {
            return forecastResult.reject.statusCode;
        }
        return forecastResult.session;
    };
}

export function runForecast(queryParams: Readonly<ForecastStreamParams>, session: StationSession) {
    return createRadarPoller({
        session,
        queryParams,
    });
}
`;

    const streamAfter = `import {
    type WeatherLookupParams,
    createWeatherFetcher,
} from './weather-fetcher.js';

export function runForecast(queryParams: Readonly<WeatherLookupParams>, session: StationSession) {
    return createWeatherFetcher({
        session,
        queryParams,
    });
}
`;

    const callerAfter = `import {createForecastSession} from '../session/create-forecast-session.js';

export type WeatherLookupParams = Pick<
    RouteHandlerParams,
    'request' | 'requestHeaders' | 'response' | 'server' | 'serverLogger'
>;

export function createWeatherFetcher({
    session,
    queryParams,
    stationOverride,
}: Readonly<{
    session: Readonly<StationSession>;
    queryParams: Readonly<WeatherLookupParams>;
    stationOverride?: Station | undefined;
}>) {
    return async ({source, httpMethod}) => {
        const forecastResult = await createForecastSession(session, {
            sourceDefinition: source,
            method: httpMethod,
            request: queryParams.request,
            requestHeaders: queryParams.requestHeaders,
            stationOverride,
        });
        if (!forecastResult.session) {
            return forecastResult.reject.statusCode;
        }
        return forecastResult.session;
    };
}
`;

    it('commits a declaration moved and renamed under its old name, leaving the rename for review', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'packages/server/src/endpoints/forecast-stream.ts': streamBefore,
            });
            repo.commitAll('base');
            repo.write({
                'packages/server/src/endpoints/forecast-stream.ts': streamAfter,
                'packages/server/src/endpoints/weather-fetcher.ts': callerAfter,
            });
            const before = repo.snapshotWorkingTree();

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /ForecastStreamParams -> WeatherLookupParams: .*\(renamed, similarity 1\.00/,
            );
            assert.matches(
                result.output,
                /createRadarPoller -> createWeatherFetcher: .*\(renamed, similarity/,
            );
            assert.deepEquals(repo.log(), [
                'Commit moved functions and consts',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);

            const destination = repo.commitLines(
                'HEAD',
                'packages/server/src/endpoints/weather-fetcher.ts',
            );
            assert.isTrue(destination.added.includes('export type ForecastStreamParams = Pick<'));
            assert.isTrue(destination.added.includes('export function createRadarPoller({'));
            assert.isTrue(destination.added.every((line) => !line.includes('stationOverride')));

            const source = repo.commitLines(
                'HEAD',
                'packages/server/src/endpoints/forecast-stream.ts',
            );
            assert.isTrue(source.removed.includes('type ForecastStreamParams = Pick<'));
            assert.isTrue(source.removed.includes('function createRadarPoller({'));
        } finally {
            repo.cleanup();
        }
    });

    it('leaves an unrelated declaration alone when the old file still uses the old name', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'packages/server/src/endpoints/forecast-stream.ts': streamBefore,
            });
            repo.commitAll('base');
            repo.write({
                'packages/server/src/endpoints/forecast-stream.ts': streamAfter.replace(
                    'createWeatherFetcher({',
                    'createRadarPoller({',
                ),
                'packages/server/src/endpoints/weather-fetcher.ts': callerAfter,
            });

            const result = runMovedDeclarations(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.mismatches(result.output, /createRadarPoller -> createWeatherFetcher/);
        } finally {
            repo.cleanup();
        }
    });
});

describe('step-02-00 then step-02-03 on a moved and renamed declaration', () => {
    it('lets the rename step commit the rename after the move step commits the move', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'packages/server/src/old-home.ts': `type OldParams = Pick<Source, 'a' | 'b'>;

export function useParams(params: Readonly<OldParams>) {
    return params;
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'packages/server/src/old-home.ts': `import {type NewParams} from './new-home.js';

export function useParams(params: Readonly<NewParams>) {
    return params;
}
`,
                'packages/server/src/new-home.ts': `export type NewParams = Pick<Source, 'a' | 'b'>;
`,
            });

            const moved = runMovedDeclarations(repo);
            const renamed = await runRenames(repo);

            assert.strictEquals(moved.status, 0, moved.output);
            assert.strictEquals(renamed.status, 0, renamed.output);
            assert.deepEquals(repo.log(), [
                'Rename OldParams to NewParams',
                'Commit moved functions and consts',
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });
});

describe('step-02-00-stage-moved-functions edge cases', () => {
    it('pluralizes the use sites of an extracted constant', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': "export const first = {format: 'yyyy/MM/dd'};\n",
                'src/b.ts': "export const second = {format: 'yyyy/MM/dd'};\n",
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': 'export const first = {format: dayFormat};\n',
                'src/b.ts': 'export const second = {format: dayFormat};\n',
                'src/config.ts': "export const dayFormat = 'yyyy/MM/dd';\n",
            });

            const result = runMovedDeclarations(repo);

            assert.matches(
                result.output,
                /dayFormat: extracted 'yyyy\/MM\/dd' into .* \(2 use sites in/,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('pluralizes the sites of an extracted expression', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': "export const first = {format: ['yyyy', 'MM']};\n",
                'src/b.ts': "export const second = {format: ['yyyy', 'MM']};\n",
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': 'export const first = {format: dayFormat};\n',
                'src/b.ts': 'export const second = {format: dayFormat};\n',
                'src/config.ts': "export const dayFormat = ['yyyy', 'MM'];\n",
            });

            const result = runMovedDeclarations(repo);

            assert.matches(
                result.output,
                /dayFormat: extracted expression into .*inlined at 2 sites/,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a new declaration alone when its lines came from nowhere', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': 'export const value = 1;\n',
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': 'export const value = 1;\n',
                'src/b.ts': `export function brandNew() {
    const first = makeFirst();
    const second = makeSecond();
    const third = makeThird();
    const fourth = makeFourth();
    const fifth = makeFifth();
    return [first, second, third, fourth, fifth];
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.matches(result.output, /No moved declarations found/);
            assert.mismatches(result.output, /looks extracted/);
        } finally {
            repo.cleanup();
        }
    });

    it('drops the export keyword when the moved declaration is no longer exported', () => {
        const repo = createTestRepo();
        try {
            const body = `function formatThing(input: string) {
    const trimmed = input.trim();
    return trimmed.toUpperCase();
}
`;
            repo.write({
                'src/a.ts': `export ${body}\nexport const keep = 1;\n`,
                'src/b.ts': 'export const other = 1;\n',
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': 'export const keep = 1;\n',
                'src/b.ts': `${body}\nexport const other = formatThing('x');\n`,
            });

            const result = runMovedDeclarations(repo);

            assert.matches(result.output, /formatThing: src\/a\.ts -> src\/b\.ts/);
            assert.isTrue(
                repo
                    .commitLines('HEAD', 'src/b.ts')
                    .added.includes('function formatThing(input: string) {'),
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a renamed move alone when two removed declarations match it equally well', () => {
        const repo = createTestRepo();
        try {
            const body = `() {
    const trimmed = makeThing().trim();
    return trimmed.toUpperCase();
}
`;
            repo.write({
                'src/a.ts': `export function firstName${body}`,
                'src/b.ts': `export function secondName${body}`,
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': 'export const a = 1;\n',
                'src/b.ts': 'export const b = 1;\n',
                'src/c.ts': `export function thirdName${body}`,
            });

            const result = runMovedDeclarations(repo);

            assert.matches(result.output, /No moved declarations found/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves alone a new declaration as long as a removed one but with different code', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': `export function firstName() {
    const trimmed = makeThing().trim();
    return trimmed.toUpperCase();
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': 'export const a = 1;\n',
                'src/c.ts': `export function thirdName() {
    const counts = [1, 2, 3].map(Number);
    return counts.join(' and ');
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.matches(result.output, /No moved declarations found/);
        } finally {
            repo.cleanup();
        }
    });
});

describe('step-02-00-stage-moved-functions local function extraction', () => {
    function runLocalFunctionExtraction({
        localBody,
        helperBody,
        callArgs,
        returnLine,
    }: Readonly<{
        localBody: string;
        helperBody: string;
        callArgs: string;
        returnLine?: string | undefined;
    }>) {
        const repo = createTestRepo();
        repo.write({
            'src/page.ts': `import {listen} from './listen.js';

export function render(dispatch: Dispatch) {
    function goToList() {
${localBody}
    }

    const label = 'back';
    return listen(label, goToList);
}
`,
        });
        repo.commitAll('base');
        repo.write({
            'src/page.ts': `import {listen} from './listen.js';
import {navigate} from './navigate.js';

export function render(dispatch: Dispatch) {
    const label = 'back';
    ${returnLine || 'return listen(label, () => {'}
        navigate(${callArgs});
    });
}
`,
            'src/navigate.ts': `export function navigate({dispatch, role}: Readonly<{dispatch: Dispatch; role: string}>) {
${helperBody}
}
`,
        });
        return {
            repo,
            output: runMovedDeclarations(repo).output,
        };
    }

    it('reports no edits when the helper body equals the old body, blank lines included', () => {
        const {repo, output} = runLocalFunctionExtraction({
            localBody: '        send(dispatch);\n\n        send(dispatch);',
            helperBody: '    send(dispatch);\n\n    send(dispatch);',
            callArgs: '{dispatch, role}',
        });

        try {
            assert.matches(
                output,
                /navigate: extracted from local goToList in src\/page\.ts into src\/navigate\.ts\n?$/,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves the callback alone when the helper is called with the wrong arguments', () => {
        const {repo, output} = runLocalFunctionExtraction({
            localBody: '        send(dispatch);',
            helperBody: '    send(dispatch);',
            callArgs: '{other: dispatch}',
        });

        try {
            assert.matches(output, /No moved declarations found/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves the callback alone when the rest of the changed line differs too', () => {
        const {repo, output} = runLocalFunctionExtraction({
            localBody: '        send(dispatch);',
            helperBody: '    send(dispatch);',
            callArgs: '{dispatch, role}',
            returnLine: 'return listen(label, extra, () => {',
        });

        try {
            assert.matches(output, /No moved declarations found/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves the callback alone when substituting the arguments cannot round-trip the old body', () => {
        const {repo, output} = runLocalFunctionExtraction({
            localBody: '        send(role, dispatch);',
            helperBody: '    send(role, role);',
            callArgs: '{dispatch, role: dispatch}',
        });

        try {
            assert.matches(output, /No moved declarations found/);
        } finally {
            repo.cleanup();
        }
    });
});

describe('step-02-00-stage-moved-functions factory extraction', () => {
    const defaultFactoryParts = {
        enclosingHead: 'function createLoader({session}: Readonly<{session: Session}>) {\n',
        enclosingTail: '}',
        enclosingBefore: '',
        localConst: `    const loadForecast: ForecastFetcher = async ({source}) => {
        return session.handle(source);
    };`,
        oldUse: `    return createWidgets({
        fetchForecast: loadForecast,
    });`,
        newUse: `    return createWidgets({
        fetchForecast: createForecastFetcher({
            session,
        }),
    });`,
        factoryBody: `    return async ({source}) => {
        return session.handle(source);
    };`,
    };

    function runFactoryExtraction(parts: Readonly<Partial<typeof defaultFactoryParts>>) {
        const {
            enclosingHead,
            enclosingTail,
            enclosingBefore,
            localConst,
            oldUse,
            newUse,
            factoryBody,
        } = {
            ...defaultFactoryParts,
            ...parts,
        };
        const repo = createTestRepo();
        repo.write({
            'src/stream.ts': `import {createWidgets} from './tools.js';

${enclosingHead}${enclosingBefore}${localConst}

${oldUse}
${enclosingTail}
`,
        });
        repo.commitAll('base');
        repo.write({
            'src/stream.ts': `import {createWidgets} from './tools.js';
import {createForecastFetcher} from './forecast-fetcher.js';

${enclosingHead}${enclosingBefore}${newUse}
${enclosingTail}
`,
            'src/forecast-fetcher.ts': `export function createForecastFetcher({session}: Readonly<{session: Session}>): ForecastFetcher {
${factoryBody}
}
`,
        });
        return {
            repo,
            output: runMovedDeclarations(repo).output,
        };
    }

    it('reports no edits when the factory body equals the old closure', () => {
        const {repo, output} = runFactoryExtraction({
            enclosingBefore: '    const {logger} = session;\n',
        });

        try {
            assert.matches(
                output,
                /createForecastFetcher: returns local loadForecast moved from src\/stream\.ts into src\/forecast-fetcher\.ts\n?$/,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('indents a synthesized factory body that starts at the left margin', () => {
        const {repo, output} = runFactoryExtraction({
            factoryBody: `return async ({source}) => {
    return session.handle(source);
};`,
        });

        try {
            assert.matches(output, /createForecastFetcher: returns local loadForecast moved/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a closure alone when its declaration line does not hold the equals sign', () => {
        const {repo, output} = runFactoryExtraction({
            localConst: `    const loadForecast: Readonly<
        ForecastFetcher
    > = async ({source}) => {
        return session.handle(source);
    };`,
        });

        try {
            assert.mismatches(output, /returns local loadForecast/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a closure alone when it is read more than once', () => {
        const {repo, output} = runFactoryExtraction({
            enclosingBefore: '    log(loadForecast);\n',
        });

        try {
            assert.mismatches(output, /returns local loadForecast/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a closure alone when the new code still reads it', () => {
        const {repo, output} = runFactoryExtraction({
            newUse: `    loadForecast.stop();
    return createWidgets({
        fetchForecast: createForecastFetcher({
            session,
        }),
    });`,
        });

        try {
            assert.mismatches(output, /returns local loadForecast/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a closure alone when it was not declared inside a top-level declaration', () => {
        const {repo, output} = runFactoryExtraction({
            enclosingHead: 'registerCaller(({session}: Readonly<{session: Session}>) => {\n',
            enclosingTail: '});',
        });

        try {
            assert.mismatches(output, /returns local loadForecast/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a closure alone when it was declared inside a nested block', () => {
        const {repo, output} = runFactoryExtraction({
            enclosingBefore: '    if (session) {\n',
            enclosingTail: '    }\n}',
        });

        try {
            assert.mismatches(output, /returns local loadForecast/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a closure alone when the declaration around it is not a function declaration', () => {
        const {repo, output} = runFactoryExtraction({
            enclosingHead: 'const createLoader = ({session}: Readonly<{session: Session}>) => {\n',
        });

        try {
            assert.mismatches(output, /returns local loadForecast/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a closure alone when the factory is called with unknown arguments', () => {
        const {repo, output} = runFactoryExtraction({
            newUse: `    return createWidgets({
        fetchForecast: createForecastFetcher({
            other: session,
        }),
    });`,
        });

        try {
            assert.mismatches(output, /returns local loadForecast/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a closure alone when the rest of the changed lines differ too', () => {
        const {repo, output} = runFactoryExtraction({
            newUse: `    return createWidgets({
        fetchForecast: createForecastFetcher({
            session,
        }),
        extra: true,
    });`,
        });

        try {
            assert.mismatches(output, /returns local loadForecast/);
        } finally {
            repo.cleanup();
        }
    });
});

describe('step-02-00-stage-moved-functions rejected shapes', () => {
    it('leaves a same-named declaration alone when it was rewritten too much even with an import', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': `export function formatThing(input: string) {
    const trimmed = input.trim();
    return trimmed.toUpperCase();
}

export const keep = formatThing('a');
`,
                'src/b.ts': 'export const other = 1;\n',
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': `import {formatThing} from './b.js';

export const keep = formatThing('a');
`,
                'src/b.ts': `export function formatThing(values: number[]) {
    return values.reduce((sum, value) => sum + value, 0);
}

export const other = 1;
`,
            });

            const result = runMovedDeclarations(repo);

            assert.matches(result.output, /No moved declarations found/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a new local const alone when nothing uses it', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': 'export function run() {\n    return 1;\n}\n',
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts':
                    'export function run() {\n    const unused = compute();\n    return 1;\n}\n',
            });

            const result = runMovedDeclarations(repo);

            assert.matches(result.output, /No moved declarations found/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a hoisted const alone when it was not inside a declaration', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.test.ts': `describe('x', () => {
    run({
        tasks: source.rows.map((row) => row.id),
    });
});
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/a.test.ts': `describe('x', () => {
    const tasks = source.rows.map((row) => row.id);
    run({
        tasks,
    });
});
`,
            });

            const result = runMovedDeclarations(repo);

            assert.matches(result.output, /No moved declarations found/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a new local const alone when no removed code matches its interpolation', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': `export function render() {
    return html\`
        <a></a>
    \`;
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': `export function render() {
    const label = compute();

    return html\`
        <a></a>
        \${label}
    \`;
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.matches(result.output, /No moved declarations found/);
        } finally {
            repo.cleanup();
        }
    });

    it('notes a hoisted template interpolation without a property key', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': `export function render(source: Source) {
    return html\`
        <p>
            \${source.rows.map((row) => row.id)}
        </p>
    \`;
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': `export function render(source: Source) {
    const tasks = source.rows.map((row) => row.id);

    return html\`
        <p>
            \${tasks}
        </p>
    \`;
}
`,
            });

            const result = runMovedDeclarations(repo);

            assert.matches(result.output, /tasks: hoisted out of its use site/);
            assert.matches(
                gitOutput(repo, [
                    'show',
                    'HEAD:src/a.ts',
                ]),
                /REVIEW NOTE: tasks was hoisted out of its use site below/,
            );
        } finally {
            repo.cleanup();
        }
    });
});
