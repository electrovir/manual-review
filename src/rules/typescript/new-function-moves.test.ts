// cspell:words dedented

import {assert} from '@augment-vir/assert';
import {createArray, mapObjectValuesSync, type PartialWithUndefined} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createTestRepo, type TestRepo} from '../../git/test-repo.mock.js';
import {runRules} from '../run-rules.js';
import {newFunctionMovesRule, stageNewFunctionMoves} from './new-function-moves.js';

function gitOutput(repo: TestRepo, args: ReadonlyArray<string>) {
    return repo.git.run(args).trim();
}

/** Runs the rule against the repo's root commit as the review base. */
function runNewFunctionMoves(repo: TestRepo) {
    const {report, skipped, leftAlonePaths} = stageNewFunctionMoves({
        git: repo.git,
        reviewBase: gitOutput(repo, [
            'rev-list',
            '--max-parents=0',
            'HEAD',
        ]),
        excludePathspecs: [],
    });
    const output = [
        ...(skipped.length ? [`New functions left for review:\n${skipped.join('\n')}`] : []),
        report.length
            ? `\nCode moved into new functions:\n${report.join('\n')}`
            : 'No code moved into new functions found.',
        ...(report.length && leftAlonePaths.length
            ? [`\nLeft alone:\n${leftAlonePaths.join('\n')}`]
            : []),
    ].join('\n');
    return {
        status: 0,
        output,
    };
}

type ScenarioFiles = Readonly<Record<string, string>>;

/** Commits `before`, writes `after`, runs the rule, and reads back `committedPaths` from HEAD. */
function runScenario({
    before,
    after,
    committedPaths = [],
}: Readonly<{
    before: ScenarioFiles;
    after: ScenarioFiles;
    committedPaths?: ReadonlyArray<string> | undefined;
}>) {
    const repo = createTestRepo();
    try {
        repo.write(before);
        repo.commitAll('base');
        repo.write(after);
        const {report, skipped} = stageNewFunctionMoves({
            git: repo.git,
            reviewBase: gitOutput(repo, [
                'rev-list',
                '--max-parents=0',
                'HEAD',
            ]),
            excludePathspecs: [],
        });
        return {
            report,
            skipped,
            committed: committedPaths.map((path) => {
                return gitOutput(repo, [
                    'show',
                    `HEAD:${path}`,
                ]);
            }),
        };
    } finally {
        repo.cleanup();
    }
}

/** Indents each line four spaces, as a statement inside a function body. */
function indentBody(lines: ReadonlyArray<string>) {
    return lines.map((line) => `    ${line}\n`).join('');
}

/**
 * A function `run` in `src/a.ts` whose body `oldBody` the PR replaces with `newBody` (by default a
 * call to the new function `helper`, declared in `src/<helperDir>b.ts` with the body
 * `helperBody`).
 */
function buildBlockScenario({
    oldBody,
    prefix = '',
    newBody = indentBody(['helper({items});']),
    helperBody = indentBody(['console.log(items);']),
    helperParams = '{items}: {items: string[]}',
    helperPrefix = '',
    helperSuffix = '',
    helperDir = '',
}: Readonly<
    {oldBody: string} & PartialWithUndefined<{
        prefix: string;
        newBody: string;
        helperBody: string;
        helperParams: string;
        helperPrefix: string;
        helperSuffix: string;
        helperDir: string;
    }>
>) {
    const signature = 'export function run(items: string[]) {';
    return {
        before: {
            'src/a.ts': `${prefix}${signature}\n${oldBody}}\n`,
        },
        after: {
            'src/a.ts': `import {helper} from './${helperDir}b.js';\n\n${prefix}${signature}\n${newBody}}\n`,
            [`src/${helperDir}b.ts`]: `${helperPrefix}export function helper(${helperParams}) {\n${helperBody}}\n${helperSuffix}`,
        },
    };
}

/** What a run did, one line per function it moved or left alone. */
function summarizeOutcome({report, skipped}: Readonly<ReturnType<typeof runScenario>>) {
    return [
        ...skipped.map((entry) => entry.replace(/^helper: (?:src\/a\.ts:[\d-]+: )?/, '')),
        ...report.map((entry) => {
            return entry
                .replace(/^helper: /, '')
                .replace(" moved into src/b.ts with the PR's signature", '')
                .replace("; the PR's body and call-site edits are left for review", '');
        }),
    ];
}

function summarizeScenarios(
    scenarios: Readonly<Record<string, ReturnType<typeof buildBlockScenario>>>,
) {
    return mapObjectValuesSync(scenarios, (name, scenario) => {
        return summarizeOutcome(runScenario(scenario));
    });
}

describe('step-02-02-stage-new-function-moves', () => {
    const filesBefore = `import {appendThemeParam} from '@cookbook/web-shared/src/data/theme-param.js';
import {reportRequestFailure} from '@cookbook/web-shared/src/data/report-request-failure.js';
import {mergeRecipeCardsEndpoint} from '@cookbook/shared/src/api/endpoints/cards.endpoints.js';
import {cardPdfEndpoint} from '@cookbook/shared/src/api/endpoints/public/public-cards.endpoints.js';
import {buildEndpointPath} from '@cookbook/shared/src/api/build-endpoint-path.js';
import {logCrash} from 'crash-logger';
import {buildUrl} from 'url-vir';

export const CookbookRecipeList = defineCookbookElement({
    render({inputs, state, patchState}) {
        return html\`
            \${listen('click', async () => {
                const recipeIds = state.selected.map((recipe) => {
                    return recipe.recipeId;
                });

                patchState({isPrinting: true});

                try {
                    const reply = await inputs.appState.apiClient
                        .fetch(mergeRecipeCardsEndpoint)
                        .POST({
                            requestData: {
                                cookbookId: inputs.cookbookId,
                                recipeIds,
                            },
                        });

                    if (!reply.success) {
                        reportRequestFailure(reply.failure.response, reply.failure.body);

                        patchState({
                            errorMessage: inputs.appState.textClient.get.CookbookRecipeList.mergeFailed,
                        });
                        return;
                    }

                    const card = reply.success.body;

                    const printUrl = appendThemeParam(
                        buildUrl(inputs.appState.apiClient.baseUrl, {
                            pathname: buildEndpointPath(cardPdfEndpoint, {
                                pathParams: {
                                    cardHash: card.cardHash,
                                    ownerId: inputs.cookbookId,
                                },
                            }),
                        }).href,
                        inputs.appState.buildInfoClient.channel,
                    );

                    globalThis.open(printUrl, '_blank');
                } catch (error) {
                    logCrash(error);
                } finally {
                    patchState({isPrinting: false});
                }
            })}
        \`;
    },
});
`;
    const filesAfter = `import {logCrash} from 'crash-logger';
import {
    MergedCardsStatus,
    printRecipeCards,
} from '@cookbook/web/src/ui/elements/common/print-recipe-cards.js';

const mergeStatusMessages = {
    [MergedCardsStatus.Failed]: 'failed',
};

export const CookbookRecipeList = defineCookbookElement({
    render({inputs, state, patchState}) {
        return html\`
            \${listen('click', async () => {
                const recipeIds = state.selected.map((recipe) => {
                    return recipe.recipeId;
                });

                patchState({isPrinting: true});

                try {
                    const status = await printRecipeCards({
                        appState: inputs.appState,
                        cookbookId: inputs.cookbookId,
                        recipeIds,
                    });

                    patchState({
                        errorMessage: mergeStatusMessages[status] || '',
                    });
                } catch (error) {
                    logCrash(error);
                } finally {
                    patchState({isPrinting: false});
                }
            })}
        \`;
    },
});
`;
    const helperFile = `import {type AppState} from '@cookbook/web-shared/src/data/app-state/app-state.js';
import {reportRequestFailure} from '@cookbook/web-shared/src/data/report-request-failure.js';
import {mergeRecipeCardsEndpoint} from '@cookbook/shared/src/api/endpoints/cards.endpoints.js';
import {cardPdfEndpoint} from '@cookbook/shared/src/api/endpoints/public/public-cards.endpoints.js';
import {type Cookbook} from '@cookbook/shared/src/app-exports.js';
import {openFileInNewTab} from '@cookbook/web/src/data/open-file.js';
import {buildEndpointPath} from '@cookbook/shared/src/api/build-endpoint-path.js';

export enum MergedCardsStatus {
    Printed = 'printed',
    Failed = 'failed',
}

/** Merges the chosen recipe cards into one printable PDF and opens it in a new tab. */
export async function printRecipeCards({
    appState,
    cookbookId,
    recipeIds,
}: Readonly<{
    appState: Readonly<AppState<void, true>>;
    cookbookId: Cookbook['id'];
    recipeIds: ReadonlyArray<string>;
}>): Promise<MergedCardsStatus> {
    const reply = await appState.apiClient.fetch(mergeRecipeCardsEndpoint).POST({
        requestData: {
            cookbookId,
            recipeIds: [...recipeIds],
        },
    });

    if (!reply.success) {
        reportRequestFailure(reply.failure.response, reply.failure.body);
        return MergedCardsStatus.Failed;
    }

    openFileInNewTab({
        appState,
        pathname: buildEndpointPath(cardPdfEndpoint, {
            pathParams: {
                cardHash: reply.success.body.cardHash,
                ownerId: cookbookId,
            },
        }),
    });

    return MergedCardsStatus.Printed;
}
`;
    const expectedCommittedHelper = `import {appendThemeParam} from '@cookbook/web-shared/src/data/theme-param.js';
import {buildUrl} from 'url-vir';
import {type AppState} from '@cookbook/web-shared/src/data/app-state/app-state.js';
import {reportRequestFailure} from '@cookbook/web-shared/src/data/report-request-failure.js';
import {mergeRecipeCardsEndpoint} from '@cookbook/shared/src/api/endpoints/cards.endpoints.js';
import {cardPdfEndpoint} from '@cookbook/shared/src/api/endpoints/public/public-cards.endpoints.js';
import {type Cookbook} from '@cookbook/shared/src/app-exports.js';
import {buildEndpointPath} from '@cookbook/shared/src/api/build-endpoint-path.js';

// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/files.element.ts:20-52.
/** Merges the chosen recipe cards into one printable PDF and opens it in a new tab. */
export async function printRecipeCards({
    appState,
    cookbookId,
    recipeIds,
    patchState,
}: Readonly<{
    appState: Readonly<AppState<void, true>>;
    cookbookId: Cookbook['id'];
    recipeIds: ReadonlyArray<string>;
    patchState: any;
}>) {
    const reply = await appState.apiClient
        .fetch(mergeRecipeCardsEndpoint)
        .POST({
            requestData: {
                cookbookId,
                recipeIds,
            },
        });

    if (!reply.success) {
        reportRequestFailure(reply.failure.response, reply.failure.body);

        patchState({
            errorMessage: appState.textClient.get.CookbookRecipeList.mergeFailed,
        });
        return;
    }

    const card = reply.success.body;

    const printUrl = appendThemeParam(
        buildUrl(appState.apiClient.baseUrl, {
            pathname: buildEndpointPath(cardPdfEndpoint, {
                pathParams: {
                    cardHash: card.cardHash,
                    ownerId: cookbookId,
                },
            }),
        }).href,
        appState.buildInfoClient.channel,
    );

    globalThis.open(printUrl, '_blank');
}
`;

    it('moves the old block into the new function verbatim, with outer-scope variables as extra params, leaving the PR edits for review', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/files.element.ts': filesBefore,
            });
            repo.commitAll('base');
            repo.write({
                'src/files.element.ts': filesAfter,
                'src/print-recipe-cards.ts': helperFile,
            });
            const before = repo.snapshotWorkingTree();

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /printRecipeCards: \d+ old lines from src\/files\.element\.ts:\d+-\d+ moved into src\/print-recipe-cards\.ts/,
            );
            assert.matches(result.output, /outer-scope `patchState` passed as extra parameter/);
            assert.deepEquals(repo.log(), [
                'Commit code moved into new functions',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);
            assert.strictEquals(repo.stagedFiles().length, 0);
            assert.strictEquals(repo.stashCount(), 0);

            assert.strictEquals(
                gitOutput(repo, [
                    'show',
                    'HEAD:src/print-recipe-cards.ts',
                ]),
                expectedCommittedHelper.trimEnd(),
            );

            const callSite = repo.commitLines('HEAD', 'src/files.element.ts');
            assert.deepEquals(
                callSite.added.map((line) => line.trim()),
                [
                    'import {',
                    'MergedCardsStatus,',
                    'printRecipeCards,',
                    "} from '@cookbook/web/src/ui/elements/common/print-recipe-cards.js';",
                    'await printRecipeCards({',
                    'appState: inputs.appState,',
                    'cookbookId: inputs.cookbookId,',
                    'recipeIds,',
                    'patchState,',
                    '});',
                ],
            );
            assert.isTrue(
                callSite.removed.some((line) => {
                    return line.includes("globalThis.open(printUrl, '_blank');");
                }),
            );
            assert.isTrue(callSite.removed.includes("import {buildUrl} from 'url-vir';"));
            assert.isTrue(!callSite.removed.includes("import {logCrash} from 'crash-logger';"));

            const remainingCallSite = gitOutput(repo, [
                'diff',
                '--',
                'src/files.element.ts',
            ]);
            assert.isTrue(
                remainingCallSite.includes(
                    '+                    const status = await printRecipeCards({',
                ),
            );
            assert.isTrue(remainingCallSite.includes('+const mergeStatusMessages = {'));
            assert.isTrue(!remainingCallSite.includes('globalThis.open'));

            const remainingHelper = gitOutput(repo, [
                'diff',
                '--',
                'src/print-recipe-cards.ts',
            ]);
            assert.isTrue(remainingHelper.includes('-    patchState: any;'));
            assert.isTrue(remainingHelper.includes('+}>): Promise<MergedCardsStatus> {'));
            assert.isTrue(remainingHelper.includes('+export enum MergedCardsStatus {'));
            assert.isTrue(remainingHelper.includes('+        return MergedCardsStatus.Failed;'));
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a new function alone when its old block returns a value or its declaration is still used afterwards', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/a.ts': `export function run(items: string[]) {
    const total = items.length * 2;
    const label = \`count \${total}\`;
    return label;
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/a.ts': `import {describeCount} from './b.js';

export function run(items: string[]) {
    return describeCount({items});
}
`,
                'src/b.ts': `export function describeCount({items}: {items: string[]}) {
    const total = items.length * 2;
    return \`count \${total}\`;
}
`,
            });

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /describeCount: src\/a\.ts:\d+-\d+: returns a value/);
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('moves only the initializer when the new call took a declaration place, leaving the statements after it', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/trend-chart.endpoint.implementation.ts': `import {weatherClient} from './weather-client.js';

export async function implementTrendChart(requestData: RequestData, dateRangeParams: DateRange) {
    const response = await weatherClient.fetchReadingHistory({
        interval: requestData.interval,
        timezone: requestData.timezone,
        window: {
            start: dateRangeParams.startAt,
            end: dateRangeParams.endAt,
        },
    });

    const labels = response.buckets.map((bucket) => bucket.label);
    const datasets = response.buckets.map((bucket) => bucket.total);

    return {labels, datasets};
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/trend-chart.endpoint.implementation.ts': `import {weatherClient} from './weather-client.js';
import {fetchTrendHistory} from './fetch-trend-history.js';

export async function implementTrendChart(requestData: RequestData, dateRangeParams: DateRange) {
    const {labels, datasets} = await fetchTrendHistory({
        weatherClient,
        requestData,
        dateRangeParams,
    });

    return {labels, datasets};
}
`,
                'src/fetch-trend-history.ts': `import {type WeatherClient} from './weather-client.js';

/** Reads the history the trend chart needs. */
export async function fetchTrendHistory({
    weatherClient,
    requestData,
    dateRangeParams,
}: Readonly<{
    weatherClient: WeatherClient;
    requestData: RequestData;
    dateRangeParams: DateRange;
}>): Promise<{labels: string[]; datasets: number[]}> {
    const response = await weatherClient.fetchReadingHistory({
        groupByStation: !!requestData.station,
        interval: requestData.interval,
        timezone: requestData.timezone,
        window: {
            start: dateRangeParams.startAt,
            end: dateRangeParams.endAt,
        },
    });

    return {
        labels: response.buckets.map((bucket) => bucket.label),
        datasets: response.buckets.map((bucket) => bucket.total),
    };
}
`,
            });
            const before = repo.snapshotWorkingTree();

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.deepEquals(repo.log(), [
                'Commit code moved into new functions',
                'base',
            ]);
            assert.deepEquals(repo.snapshotWorkingTree(), before);

            assert.strictEquals(
                gitOutput(repo, [
                    'show',
                    'HEAD:src/fetch-trend-history.ts',
                ]),
                `import {type WeatherClient} from './weather-client.js';

// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/trend-chart.endpoint.implementation.ts:4-11.
/** Reads the history the trend chart needs. */
export async function fetchTrendHistory({
    weatherClient,
    requestData,
    dateRangeParams,
}: Readonly<{
    weatherClient: WeatherClient;
    requestData: RequestData;
    dateRangeParams: DateRange;
}>) {
    return await weatherClient.fetchReadingHistory({
        interval: requestData.interval,
        timezone: requestData.timezone,
        window: {
            start: dateRangeParams.startAt,
            end: dateRangeParams.endAt,
        },
    });
}`,
            );

            assert.strictEquals(
                gitOutput(repo, [
                    'show',
                    'HEAD:src/trend-chart.endpoint.implementation.ts',
                ]),
                `import {weatherClient} from './weather-client.js';
import {fetchTrendHistory} from './fetch-trend-history.js';

export async function implementTrendChart(requestData: RequestData, dateRangeParams: DateRange) {
    const response = await fetchTrendHistory({
        weatherClient,
        requestData,
        dateRangeParams,
    });

    const labels = response.buckets.map((bucket) => bucket.label);
    const datasets = response.buckets.map((bucket) => bucket.total);

    return {labels, datasets};
}`,
            );

            const committed = repo.commitLines('HEAD');
            assert.isTrue(committed.added.every((line) => !line.includes('groupByStation')));
            assert.isTrue(committed.added.every((line) => !line.includes('response.buckets.map')));
            const remaining = gitOutput(repo, [
                'diff',
                '--',
                'src/fetch-trend-history.ts',
            ]);
            assert.isTrue(remaining.includes('+        groupByStation: !!requestData.station,'));
            assert.isTrue(
                remaining.includes(
                    '+    const response = await weatherClient.fetchReadingHistory({',
                ),
            );
            assert.isTrue(
                repo.git
                    .run([
                        'diff',
                        '--',
                        'src/trend-chart.endpoint.implementation.ts',
                    ])
                    .includes('+    const {labels, datasets} = await fetchTrendHistory({'),
            );
        } finally {
            repo.cleanup();
        }
    });

    it('moves a synchronous initializer with positional parameters and drops the import it took along', () => {
        const repo = createTestRepo();
        repo.write({
            'src/report.ts': `import {buildTotals} from './totals.js';

export function renderReport(rows: Row[], config: Config) {
    const totals = buildTotals(rows, config.rounding);

    return totals.map((total) => total.label);
}
`,
        });
        repo.commitAll('base');
        repo.write({
            'src/report.ts': `import {summarizeRows} from './summarize-rows.js';

export function renderReport(rows: Row[], config: Config) {
    const summary = summarizeRows(rows, config);

    return summary.labels;
}
`,
            'src/summarize-rows.ts': `import {buildTotals} from './totals.js';

export function summarizeRows(rows: Row[], config: Config) {
    const totals = buildTotals(rows, config.rounding);

    return {labels: totals.map((total) => total.label)};
}
`,
        });
        const before = repo.snapshotWorkingTree();

        const result = runNewFunctionMoves(repo);

        assert.strictEquals(result.status, 0, result.output);
        assert.deepEquals(repo.log(), [
            'Commit code moved into new functions',
            'base',
        ]);
        assert.deepEquals(repo.snapshotWorkingTree(), before);

        assert.strictEquals(
            gitOutput(repo, [
                'show',
                'HEAD:src/summarize-rows.ts',
            ]),
            `import {buildTotals} from './totals.js';

// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/report.ts:4-4.
export function summarizeRows(rows: Row[], config: Config) {
    return buildTotals(rows, config.rounding);
}`,
        );
        assert.strictEquals(
            gitOutput(repo, [
                'show',
                'HEAD:src/report.ts',
            ]),
            `import {summarizeRows} from './summarize-rows.js';

export function renderReport(rows: Row[], config: Config) {
    const totals = summarizeRows(rows, config);

    return totals.map((total) => total.label);
}`,
        );
    });

    const triageBefore = `export async function triage(context: Context, result: Result) {
    if (result.reply) {
        await context.messageMember(result.reply);
    }
}
`;

    it('leaves a new function alone when its call is only an argument to another call', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/triage.ts': triageBefore,
            });
            repo.commitAll('base');
            repo.write({
                'src/triage.ts': `export async function triage(context: Context, result: Result) {
    if (result.reply) {
        await context.postToMembers(
            result.reply,
            findThread({
                input: context.input,
                timestamp: result.timestamp,
            }),
        );
    }
}

function findThread(params: Readonly<{input: Input; timestamp: string}>) {
    return params.input.thread;
}
`,
            });

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /No code moved into new functions found/);
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('passes extra parameters after a multi-line object argument as separate arguments', () => {
        const repo = createTestRepo();
        repo.write({
            'src/triage.ts': triageBefore,
        });
        repo.commitAll('base');
        repo.write({
            'src/triage.ts': `export async function triage(context: Context, result: Result) {
    if (result.reply) {
        await notifyMember({
            reply: result.reply,
            timestamp: result.timestamp,
        });
    }
}

async function notifyMember(params: Readonly<{reply: string; timestamp: string}>) {
    await params.context.postToMembers(params.reply);
}
`,
        });

        const result = runNewFunctionMoves(repo);

        assert.strictEquals(result.status, 0, result.output);
        assert.matches(result.output, /outer-scope `context`, `result` passed as extra parameters/);
        assert.deepEquals(repo.log(), [
            'Commit code moved into new functions',
            'base',
        ]);
        assert.strictEquals(
            gitOutput(repo, [
                'show',
                'HEAD:src/triage.ts',
            ]),
            `export async function triage(context: Context, result: Result) {
    if (result.reply) {
        await notifyMember({
            reply: result.reply,
            timestamp: result.timestamp,
        }, context, result);
    }
}

// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/triage.ts:3-3.
async function notifyMember(params: Readonly<{reply: string; timestamp: string}>, context: any, result: any) {
    await context.messageMember(result.reply);
}`,
        );
    });

    function stageNotify({
        repo,
        before,
        after,
    }: Readonly<{repo: TestRepo; before: string; after: string}>) {
        repo.write({
            'src/a.ts': before,
        });
        repo.commitAll('base');
        repo.write({
            'src/a.ts': `${after}
async function notify(ctx: Ctx) {
    await ctx.send(ctx.id);
    await ctx.log(ctx.id);
}
`,
        });
        return runNewFunctionMoves(repo);
    }

    it('moves a call that sits under a case label', () => {
        const repo = createTestRepo();
        try {
            const result = stageNotify({
                repo,
                before: `export async function f(ctx: Ctx, k: number) {
    switch (k) {
        case 1:
            await ctx.send(ctx.id);
            await ctx.log(ctx.id);
            break;
    }
}
`,
                after: `export async function f(ctx: Ctx, k: number) {
    switch (k) {
        case 1:
            await notify(ctx);
            break;
    }
}
`,
            });

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /notify: 2 old lines from src\/a\.ts:4-5 moved/);
            assert.deepEquals(repo.log(), [
                'Commit code moved into new functions',
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a new function alone when its call is the value of an object key named default', () => {
        const repo = createTestRepo();
        try {
            const result = stageNotify({
                repo,
                before: `export async function f(ctx: Ctx, on: boolean) {
    if (on) {
        await ctx.send(ctx.id);
        await ctx.log(ctx.id);
    }
}
`,
                after: `export async function f(ctx: Ctx, on: boolean) {
    if (on) {
        const handlers = {default: notify(ctx)};
    }
}
`,
            });

            assert.strictEquals(result.status, 0, result.output);
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('moves a call below a regex literal that holds quotes', () => {
        const repo = createTestRepo();
        try {
            const result = stageNotify({
                repo,
                before: `export async function f(ctx: Ctx) {
    const isQuoted = /^["']/.test(ctx.id) && 4 / 2 > 1;
    if (isQuoted) {
        await ctx.send(ctx.id);
        await ctx.log(ctx.id);
    }
}
`,
                after: `export async function f(ctx: Ctx) {
    const isQuoted = /^["']/.test(ctx.id) && 4 / 2 > 1;
    if (isQuoted) {
        await notify(ctx);
    }
}
`,
            });

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /notify: 2 old lines from src\/a\.ts:4-5 moved/);
            assert.deepEquals(repo.log(), [
                'Commit code moved into new functions',
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('moves a call below a top-level regex literal that holds quotes and brackets', () => {
        const repo = createTestRepo();
        try {
            const result = stageNotify({
                repo,
                before: String.raw`const p = /^["'(\[]/;

export async function f(ctx: Ctx, on: boolean) {
    if (on) {
        await ctx.send(ctx.id);
        await ctx.log(ctx.id);
    }
}
`,
                after: String.raw`const p = /^["'(\[]/;

export async function f(ctx: Ctx, on: boolean) {
    if (on) {
        await notify(ctx);
    }
}
`,
            });

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /notify: 2 old lines from src\/a\.ts:5-6 moved/);
            assert.deepEquals(repo.log(), [
                'Commit code moved into new functions',
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves the initializer alone when it uses something declared at the top of its old file', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/report.ts': `function roundEverything(rows: Row[]) {
    return rows;
}

export function renderReport(rows: Row[]) {
    const totals = roundEverything(rows);

    return totals.length;
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/report.ts': `import {summarizeRows} from './summarize-rows.js';

function roundEverything(rows: Row[]) {
    return rows;
}

export function renderReport(rows: Row[]) {
    const summary = summarizeRows(rows);

    return summary.count;
}
`,
                'src/summarize-rows.ts': `export function summarizeRows(rows: Row[]) {
    const totals = rows.map((row) => row);

    return {count: totals.length};
}
`,
            });

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(
                result.output,
                /summarizeRows: src\/report\.ts:\d+-\d+: uses .roundEverything. declared at the top of its old file/,
            );
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves the declaration alone when its initializer does not start on the same line', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/run.ts': `import {fetchThing} from './fetch-thing.js';

export async function run(input: Input) {
    const veryLongDescriptiveValueName =
        await fetchThing({input, extra: true});

    return veryLongDescriptiveValueName.total;
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/run.ts': `import {loadThing} from './load-thing.js';

export async function run(input: Input) {
    const {total} = await loadThing({input});

    return total;
}
`,
                'src/load-thing.ts': `import {fetchThing} from './fetch-thing.js';

export async function loadThing({input}: {input: Input}) {
    const veryLongDescriptiveValueName =
        await fetchThing({input, extra: true});

    return {total: veryLongDescriptiveValueName.total};
}
`,
            });

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /loadThing: src\/run\.ts:\d+-\d+: /);
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('renames a function whose body moved into a new function it now calls, and forwards from the old name', () => {
        const repo = createTestRepo();
        try {
            const oldTools = `export function createTools({
    accessType,
    invoke,
    onCall,
}: {
    accessType: string;
    invoke: Invoke;
    onCall: (name: string) => void;
}) {
    return endpointsFor(accessType).map((endpoint) => {
        const name = endpoint.path.toLowerCase();
        const shape = readShape(endpoint);
        const schema = shape ? toJsonSchema(shape) : undefined;

        return tool({
            name,
            description: endpoint.description,
            parameters: schema,
            async execute(input) {
                onCall(name);
                return await invoke({endpoint, input});
            },
        });
    });
}
`;
            repo.write({
                'src/tools.ts': oldTools,
                'src/tools.test.ts': 'describe(buildToolDefinitions.name, () => {});\n',
            });
            repo.commitAll('base');
            repo.write({
                'src/tools.ts': `export function buildToolDefinitions({accessType}: {accessType: string}) {
    return endpointsFor(accessType).map((endpoint) => {
        const name = endpoint.path.toLowerCase();
        const shape = readShape(endpoint);
        const schema = shape ? toJsonSchema(shape) : undefined;

        return {
            name,
            description: endpoint.description,
            parameters: schema,
            endpoint,
        };
    });
}

export function createTools({
    accessType,
    invoke,
    onCall,
}: {
    accessType: string;
    invoke: Invoke;
    onCall: (name: string) => void;
}) {
    return buildToolDefinitions({accessType}).map((definition) => {
        return tool({
            ...definition,
            async execute(input) {
                onCall(definition.name);
                return await invoke({endpoint: definition.endpoint, input});
            },
        });
    });
}
`,
            });

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.deepEquals(repo.log(), [
                'Commit function bodies moved into new functions',
                'base',
            ]);
            const [
                note,
                head,
                ...rest
            ] = gitOutput(repo, [
                'show',
                'HEAD:src/tools.ts',
            ]).split('\n');
            assert.matches(
                note || '',
                /^\/\/ REVIEW NOTE: .*Body moved unchanged from createTools, which now forwards to it\.$/,
            );
            assert.strictEquals(
                [
                    head,
                    ...rest,
                ].join('\n'),
                `${oldTools.replace('function createTools(', 'function buildToolDefinitions(')}
export function createTools({
    accessType,
    invoke,
    onCall,
}: {
    accessType: string;
    invoke: Invoke;
    onCall: (name: string) => void;
}) {
    return buildToolDefinitions({accessType, invoke, onCall});
}`,
            );
            assert.strictEquals(repo.statusShort().length, 1);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a function alone when it keeps much of its old body beside the call to the new function', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/client.ts': `export function createClient({db}: {db: Db}) {
    const cache = createCache();
    const limiter = createLimiter();
    const logger = createLogger();

    return {
        cache,
        limiter,
        logger,
        async loadUser(id: string) {
            const row = await db.find(id);
            const organization = await db.findOrganization(row.organizationId);
            const warehouses = await db.findWarehouses(row.id);
            const settings = await db.findSettings(row.id);
            const permissions = row.permissions.map(toPermission);
            const flags = organization.flags.map(toFlag);
            const isTest = row.isTest || organization.isTest;
            const isAdmin = row.isAdmin && organization.isInternal;
            const names = warehouses.map(toName);
            return {...row, permissions, flags, isTest, isAdmin, names, settings};
        },
    };
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/client.ts': `export async function loadUser({db, id}: {db: Db; id: string}) {
    const row = await db.find(id);
    const organization = await db.findOrganization(row.organizationId);
    const warehouses = await db.findWarehouses(row.id);
    const settings = await db.findSettings(row.id);
    const permissions = row.permissions.map(toPermission);
    const flags = organization.flags.map(toFlag);
    const isTest = row.isTest || organization.isTest;
    const isAdmin = row.isAdmin && organization.isInternal;
    const names = warehouses.map(toName);
    return {...row, permissions, flags, isTest, isAdmin, names, settings};
}

export function createClient({db}: {db: Db}) {
    const cache = createCache();
    const limiter = createLimiter();
    const logger = createLogger();

    return {
        cache,
        limiter,
        logger,
        loadUser(id: string) {
            return loadUser({db, id});
        },
    };
}
`,
            });

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.mismatches(result.output, /Function bodies moved into new functions/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a function alone when the new function took a nested block out of it and dedented it', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/client.ts': `export function createClient({db}: {db: Db}) {
    return new Client({
        async loadUser(id: string) {
            const row = await db.find(id);
            const organization = await db.findOrganization(row.organizationId);
            const warehouses = await db.findWarehouses(row.id);
            const settings = await db.findSettings(row.id);
            const permissions = row.permissions.map(toPermission);
            const flags = organization.flags.map(toFlag);
            const isTest = row.isTest || organization.isTest;
            const isAdmin = row.isAdmin && organization.isInternal;
            const names = warehouses.map(toName);
            return {...row, permissions, flags, isTest, isAdmin, names, settings};
        },
    });
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/client.ts': `export async function loadUser({db, id}: {db: Db; id: string}) {
    const row = await db.find(id);
    const organization = await db.findOrganization(row.organizationId);
    const warehouses = await db.findWarehouses(row.id);
    const settings = await db.findSettings(row.id);
    const permissions = row.permissions.map(toPermission);
    const flags = organization.flags.map(toFlag);
    const isTest = row.isTest || organization.isTest;
    const isAdmin = row.isAdmin && organization.isInternal;
    const names = warehouses.map(toName);
    return {...row, permissions, flags, isTest, isAdmin, names, settings};
}

export function createClient({db}: {db: Db}) {
    return new Client({
        loadUser(id: string) {
            return loadUser({db, id});
        },
    });
}
`,
            });

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.mismatches(result.output, /Function bodies moved into new functions/);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a template interpolation alone even when its brackets balance', () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/view.ts': `export function render(sentAt: string, isPortal: boolean) {
    return html\`
        <p>
            \${isPortal
                ? format(sentAt)
                : html\`<b>\${sentAt}</b>\`}
        </p>
    \`;
}
`,
            });
            repo.commitAll('base');
            repo.write({
                'src/view.ts': `export function render(sentAt: string, isPortal: boolean) {
    return html\`
        <p>
            \${getSentAt({sentAt})}
        </p>
    \`;
}
`,
                'src/sent-at.ts': `export function getSentAt({sentAt}: {sentAt: string}) {
    return format(sentAt);
}
`,
            });

            const result = runNewFunctionMoves(repo);

            assert.strictEquals(result.status, 0, result.output);
            assert.matches(result.output, /No code moved into new functions found\./);
            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });

    it('reads past comments, escaped quotes, and templates in the surrounding code', () => {
        const prefix = [
            "// a ' line comment",
            '/* block * comment */',
            'const plain = `a\\`b`;',
            'const message = `count ${plain.length}`;',
            String.raw`const quoted = 'it\'s';`,
            '',
            '',
        ].join('\n');

        const outcome = summarizeOutcome(
            runScenario(
                buildBlockScenario({
                    prefix,
                    oldBody: indentBody([String.raw`console.log(items, 'it\'s');`]),
                    newBody: indentBody([String.raw`helper({items, label: 'it\'s'});`]),
                    helperParams: '{items, label}: {items: string[]; label: string}',
                    helperBody: indentBody(['console.log(items, label);']),
                }),
            ),
        );

        assert.deepEquals(outcome, ['1 old lines from src/a.ts:8-8']);
    });

    it('leaves a call alone when its parenthesis never closes', () => {
        const outcome = runScenario({
            before: {
                'src/a.ts': 'export function run(items: string[]) {\n    console.log(items);\n}\n',
            },
            after: {
                'src/a.ts':
                    "import {helper} from './b.js';\n\nexport function run(items: string[]) {\n    helper({items;\n}\n",
                'src/b.ts':
                    'export function helper({items}: {items: string[]}) {\n    console.log(items);\n}\n',
            },
        });

        assert.deepEquals(summarizeOutcome(outcome), []);
    });

    it('splits a declaration at its initializer only when the statement is plain', () => {
        function declarationScenario({
            oldLines,
            initializer,
        }: Readonly<{oldLines: ReadonlyArray<string>; initializer: string}>) {
            return buildBlockScenario({
                oldBody: indentBody([
                    ...oldLines,
                    'console.log(label);',
                ]),
                newBody: indentBody([
                    'const label = helper({items});',
                    'console.log(label);',
                ]),
                helperBody: indentBody([initializer]),
            });
        }

        const outcomes = summarizeScenarios({
            escapedQuote: declarationScenario({
                oldLines: [
                    String.raw`const label = items.map((item) => item + 'it\'s').join(', ');`,
                ],
                initializer: 'return items.join(label);',
            }),
            trailingLineComment: declarationScenario({
                oldLines: ["const label = items.join(', '); // joined"],
                initializer: 'return items.join(label);',
            }),
            blockComment: declarationScenario({
                oldLines: ["const label = items.join(', '); /* joined */"],
                initializer: 'return items.join(label);',
            }),
            unclosedTemplate: declarationScenario({
                oldLines: [
                    'const label = `a',
                    'b ${items.length}`;',
                ],
                initializer: 'return items.join(label);',
            }),
            regexBracket: declarationScenario({
                oldLines: [String.raw`const label = items.filter((item) => /\)/.test(item));`],
                initializer: 'return items.filter((item) => /x/.test(item));',
            }),
            functionTypeAnnotation: declarationScenario({
                oldLines: ['const label: () => void = () => console.log(items);'],
                initializer: 'return () => console.log(items);',
            }),
            destructuringOverSeveralLines: declarationScenario({
                oldLines: [
                    'const {',
                    '    label,',
                    '} = items;',
                ],
                initializer: 'return {label: items[0]};',
            }),
            quotedTypeAnnotation: declarationScenario({
                oldLines: ["const label: 'it\\'s' | `b` | \"c\" = items.join(', ');"],
                initializer: 'return items.join(label);',
            }),
            bracketNeverCloses: declarationScenario({
                oldLines: ['const label = items.concat(['],
                initializer: 'return items;',
            }),
            assignmentWithoutDeclaration: declarationScenario({
                oldLines: ['label = items.length;'],
                initializer: 'return items.length;',
            }),
        });

        assert.deepEquals(outcomes, {
            bracketNeverCloses: [
                'removed lines are not whole statements',
            ],
            quotedTypeAnnotation: [
                '1 old lines from src/a.ts:2-2',
            ],
            escapedQuote: [
                '1 old lines from src/a.ts:2-2',
            ],
            trailingLineComment: [
                'declares `label`, which the old scope keeps using',
            ],
            blockComment: [
                'declares `label`, which the old scope keeps using',
            ],
            unclosedTemplate: [
                'declares `label`, which the old scope keeps using',
            ],
            regexBracket: [
                'removed lines are not whole statements',
            ],
            functionTypeAnnotation: [
                'declares `label`, which the old scope keeps using',
            ],
            destructuringOverSeveralLines: [
                'declares `label`, which the old scope keeps using',
            ],
            assignmentWithoutDeclaration: [
                'assigns to `label` from the enclosing scope',
            ],
        });
    });

    it('leaves a block alone when its removed lines are not a whole movable statement list', () => {
        const outcomes = summarizeScenarios({
            commentOnly: buildBlockScenario({
                oldBody: indentBody(['// only a comment']),
            }),
            closingBracketFirst: {
                before: {
                    'src/a.ts':
                        'export function run(items: string[]) {\n    if (items) {\n        one();\n        two();\n    }\n    three();\n}\n',
                },
                after: {
                    'src/a.ts':
                        "import {helper} from './b.js';\n\nexport function run(items: string[]) {\n    if (items) {\n        one();\n        helper({items});\n    three();\n}\n",
                    'src/b.ts':
                        'export function helper({items}: {items: string[]}) {\n    console.log(items);\n}\n',
                },
            },
            openingBracketLeftOpen: buildBlockScenario({
                oldBody: indentBody([
                    'if (items) {',
                    '    console.log(items);',
                    '}',
                ]),
                newBody: indentBody([
                    'helper({items});',
                    '    console.log(items);',
                    '}',
                ]),
            }),
            noSemicolon: buildBlockScenario({
                oldBody: indentBody(['console.log(items)']),
            }),
            forbiddenToken: buildBlockScenario({
                oldBody: indentBody(['console.log(arguments);']),
            }),
            declaredNameUsedLater: buildBlockScenario({
                oldBody: indentBody([
                    'const total = items.length;',
                    'console.log(total);',
                ]),
                newBody: indentBody([
                    'helper({items});',
                    'console.log(total);',
                ]),
            }),
            earlyReturnBeforeMoreCode: buildBlockScenario({
                oldBody: indentBody([
                    'if (!items.length) {',
                    '    return;',
                    '}',
                    "console.log('a');",
                    'console.log(items);',
                ]),
                newBody: indentBody([
                    'helper({items});',
                    'console.log(items);',
                ]),
            }),
            callWithUnknownArgument: buildBlockScenario({
                oldBody: indentBody(['console.log(items);']),
                newBody: indentBody(['helper({items, other: 1});']),
            }),
            callWithNothingRemoved: {
                before: {
                    'src/a.ts':
                        'export function run(items: string[]) {\n    console.log(items);\n}\n',
                },
                after: {
                    'src/a.ts':
                        "import {helper} from './b.js';\n\nexport function run(items: string[]) {\n    console.log(items);\n    helper({items});\n}\n",
                    'src/b.ts':
                        'export function helper({items}: {items: string[]}) {\n    console.log(items);\n}\n',
                },
            },
            removedFromTemplateText: {
                before: {
                    'src/a.ts':
                        'export function run() {\n    const text = `\n        one\n\n        two`;\n    return text;\n}\n',
                },
                after: {
                    'src/a.ts':
                        "import {helper} from './b.js';\n\nexport function run() {\n    const text = `\n\n`;\n    helper({});\n    return text;\n}\n",
                    'src/b.ts': 'export function helper({}: {}) {\n    console.log(1);\n}\n',
                },
            },
        });

        assert.deepEquals(outcomes, {
            commentOnly: [
                'no code removed',
            ],
            closingBracketFirst: [
                'removed lines are not whole statements',
            ],
            openingBracketLeftOpen: [
                'removed lines are not whole statements',
            ],
            noSemicolon: [
                'removed lines are not whole statements',
            ],
            forbiddenToken: [
                'uses `arguments`',
            ],
            declaredNameUsedLater: [
                'declares `total`, which the old scope keeps using',
            ],
            earlyReturnBeforeMoreCode: [
                'contains an early return but does not end its function',
            ],
            callWithUnknownArgument: [
                'call arguments do not match the parameters',
            ],
            callWithNothingRemoved: [
                'nothing removed at the call',
            ],
            removedFromTemplateText: [
                'removed lines are inside a template literal',
            ],
        });
    });

    it('leaves a block alone when it assigns to a variable from the enclosing scope', () => {
        const outcomes = summarizeScenarios(
            mapObjectValuesSync(
                {
                    assign: 'total = 1;',
                    addAssign: 'total += 1;',
                    postIncrement: 'total++;',
                    postDecrement: 'total--;',
                    preIncrement: '++total;',
                    preDecrement: '--total;',
                    comparison: 'console.log(total == 1, total >= 2, total === 3);',
                },
                (name, statement) => {
                    return buildBlockScenario({
                        oldBody: indentBody([statement]),
                    });
                },
            ),
        );

        assert.deepEquals(outcomes, {
            assign: [
                'assigns to `total` from the enclosing scope',
            ],
            addAssign: [
                'assigns to `total` from the enclosing scope',
            ],
            postIncrement: [
                'assigns to `total` from the enclosing scope',
            ],
            postDecrement: [
                'assigns to `total` from the enclosing scope',
            ],
            preIncrement: [
                'assigns to `total` from the enclosing scope',
            ],
            preDecrement: [
                'assigns to `total` from the enclosing scope',
            ],
            comparison: [
                '1 old lines from src/a.ts:2-2; outer-scope `total` passed as extra parameter',
            ],
        });
    });

    it('moves a block that declares its own names and takes everything else as extra parameters', () => {
        const outcomes = summarizeScenarios({
            localDeclarations: buildBlockScenario({
                oldBody: indentBody([
                    'const {first, second: renamed} = items;',
                    'function inner() {',
                    '    console.log(1);',
                    '}',
                    'try {',
                    '    inner();',
                    '} catch (error) {',
                    '    console.log(error, first, renamed);',
                    '}',
                    'items.map((item) => item);',
                    'items.map(({id}, [head]) => id + head);',
                    'items.map(single => single);',
                ]),
            }),
            ternaryOperands: buildBlockScenario({
                oldBody: indentBody([
                    'const info = {count: items.length, label: (flag ? yes : no)};',
                    'console.log(info);',
                ]),
            }),
            topLevelTernary: buildBlockScenario({
                oldBody: indentBody(['flag ? yes : no;']),
            }),
            nestedTernary: buildBlockScenario({
                oldBody: indentBody([
                    'if (items.length) {',
                    '    console.log({label: items.length > 1 ? plural : singular, key: 1});',
                    '}',
                ]),
            }),
            caseLabel: buildBlockScenario({
                oldBody: indentBody([
                    'switch (items.length) {',
                    '    case limit:',
                    '        console.log(1);',
                    '}',
                ]),
            }),
        });

        assert.deepEquals(outcomes, {
            localDeclarations: [
                '12 old lines from src/a.ts:2-13',
            ],
            ternaryOperands: [
                '2 old lines from src/a.ts:2-3; outer-scope `flag`, `yes`, `no` passed as extra parameters',
            ],
            topLevelTernary: [
                '1 old lines from src/a.ts:2-2; outer-scope `flag`, `yes`, `no` passed as extra parameters',
            ],
            nestedTernary: [
                '3 old lines from src/a.ts:2-4; outer-scope `plural`, `singular` passed as extra parameters',
            ],
            caseLabel: [
                '4 old lines from src/a.ts:2-5; outer-scope `limit` passed as extra parameter',
            ],
        });
    });

    it('moves a block that ends its function only when it is followed by closing clauses', () => {
        function buildCallbackScenario(tail: ReadonlyArray<string>) {
            return {
                before: {
                    'src/a.ts': `export function run(items: string[]) {\n${indentBody([
                        'items.forEach((item) => {',
                        '    try {',
                        '        if (!item) {',
                        '            return;',
                        '        }',
                        '        console.log(item);',
                        ...tail,
                        '});',
                    ])}}\n`,
                },
                after: {
                    'src/a.ts': `import {helper} from './b.js';\n\nexport function run(items: string[]) {\n${indentBody(
                        [
                            'items.forEach((item) => {',
                            '    try {',
                            '        helper({item});',
                            ...tail,
                            '});',
                        ],
                    )}}\n`,
                    'src/b.ts':
                        'export function helper({item}: {item: string}) {\n    if (!item) {\n        return;\n    }\n    console.log(item);\n}\n',
                },
            };
        }

        const outcomes = summarizeScenarios({
            catchAndFinally: buildCallbackScenario([
                '} catch (error) {',
                '    console.log(error);',
                '} finally {',
                "    console.log('done');",
                '}',
            ]),
            catchWithoutBinding: buildCallbackScenario([
                '} catch {',
                '    console.log(1);',
                '}',
            ]),
            catchBindingNeverCloses: buildCallbackScenario([
                '} catch (error {{{',
                '    console.log(error);',
            ]),
            finallyWithoutBlock: buildCallbackScenario(['} finally ;']),
            finallyBlockNeverCloses: buildCallbackScenario([
                '} finally {{{{{',
                '    console.log(1);',
            ]),
        });

        assert.deepEquals(outcomes, {
            catchAndFinally: ['4 old lines from src/a.ts:4-7'],
            catchWithoutBinding: ['4 old lines from src/a.ts:4-7'],
            catchBindingNeverCloses: ['contains an early return but does not end its function'],
            finallyWithoutBlock: ['contains an early return but does not end its function'],
            finallyBlockNeverCloses: ['contains an early return but does not end its function'],
        });
    });

    it('adds extra parameters to the new function in the style of its own parameters', () => {
        const usesOuter = indentBody(['console.log(items, outer);']);
        const outcomes = mapObjectValuesSync(
            {
                positionalWithoutParams: buildBlockScenario({
                    oldBody: indentBody(['console.log(outer);']),
                    newBody: indentBody(['helper();']),
                    helperParams: '',
                }),
                emptyObjectOnOneLine: buildBlockScenario({
                    oldBody: indentBody(['console.log(outer);']),
                    newBody: indentBody(['helper({});']),
                    helperParams: '{}: {}',
                }),
                emptyObjectOverTwoLines: buildBlockScenario({
                    oldBody: indentBody(['console.log(outer);']),
                    newBody: indentBody([
                        'helper({',
                        '});',
                    ]),
                    helperParams: '{}: {}',
                }),
                argumentsWithoutIndent: buildBlockScenario({
                    oldBody: usesOuter,
                    newBody: indentBody([
                        'helper({',
                        'items,',
                        '});',
                    ]),
                }),
            },
            (name, scenario) => {
                return runScenario({
                    ...scenario,
                    committedPaths: ['src/b.ts'],
                }).committed.flatMap((text) => text.split('\n'));
            },
        );

        assert.deepEquals(outcomes, {
            argumentsWithoutIndent: [
                '// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/a.ts:2-2.',
                'export function helper({items, outer}: {items: string[]; outer: any}) {',
                '    console.log(items, outer);',
                '}',
            ],
            emptyObjectOnOneLine: [
                '// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/a.ts:2-2.',
                'export function helper({outer}: {outer: any}) {',
                '    console.log(outer);',
                '}',
            ],
            emptyObjectOverTwoLines: [
                '// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/a.ts:2-2.',
                'export function helper({outer}: {outer: any}) {',
                '    console.log(outer);',
                '}',
            ],
            positionalWithoutParams: [
                '// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/a.ts:2-2.',
                'export function helper(outer: any) {',
                '    console.log(outer);',
                '}',
            ],
        });
    });

    it('leaves a new function alone when its signature cannot be extended or rebuilt', () => {
        function withHelperFile({
            helperFile,
            oldBody = indentBody(['console.log(items);']),
        }: Readonly<{helperFile: string} & PartialWithUndefined<{oldBody: string}>>) {
            const scenario = buildBlockScenario({
                oldBody,
            });
            return {
                ...scenario,
                after: {
                    ...scenario.after,
                    'src/b.ts': helperFile,
                },
            };
        }
        const body = '    console.log(items);\n}\n';
        const usesOuter = indentBody(['console.log(items, outer);']);

        const outcomes = summarizeScenarios({
            typeIsAnAlias: withHelperFile({
                oldBody: usesOuter,
                helperFile: `type Params = {items: string[]};\n\nexport function helper({items}: Params) {\n${body}`,
            }),
            oneLine: withHelperFile({
                helperFile:
                    'export function helper({items}: {items: string[]}) { console.log(items); }\n',
            }),
            openingBracketInCommentBeforeParams: withHelperFile({
                helperFile: `export function helper(/* ( */ {items}: {items: string[]}) {\n${body}`,
            }),
            openingBraceInCommentInDestructure: withHelperFile({
                oldBody: usesOuter,
                helperFile: `export function helper({items /* { */}: {items: string[]}) {\n${body}`,
            }),
            openingBraceOnlyInComment: withHelperFile({
                oldBody: usesOuter,
                helperFile: `export function helper(/* { */ items: string[]) {\n${body}`,
            }),
            openingBraceInCommentBeforeType: withHelperFile({
                oldBody: usesOuter,
                helperFile: `export function helper({items}: /* { */ {items: string[]}) {\n${body}`,
            }),
        });

        assert.deepEquals(outcomes, {
            oneLine: ['could not rebuild its signature'],
            openingBraceOnlyInComment: ['could not rebuild its signature'],
            openingBraceInCommentBeforeType: ['could not rebuild its signature'],
            openingBraceInCommentInDestructure: ['could not rebuild its signature'],
            openingBracketInCommentBeforeParams: ['could not rebuild its signature'],
            typeIsAnAlias: ['could not rebuild its signature'],
        });
    });

    it('returns the new functions it left alone as notes', async () => {
        const repo = createTestRepo();
        try {
            const scenario = buildBlockScenario({
                oldBody: indentBody(['console.log(items);']),
            });
            repo.write(scenario.before);
            const reviewBase = repo.commitAll('base');
            repo.write({
                ...scenario.after,
                'src/b.ts':
                    'export function helper({items}: {items: string[]}) { console.log(items); }\n',
            });

            assert.deepEquals(
                await newFunctionMovesRule.run({
                    git: repo.git,
                    reviewBase,
                    excludePathspecs: [],
                }),
                ['helper: could not rebuild its signature'],
            );
        } finally {
            repo.cleanup();
        }
    });

    it('writes imports the moved block needs into the new function file, relative to that file', () => {
        const oldImports = [
            "import {format} from './format.js';",
            "import type {Row} from './row.js';",
            "import {type Cell} from './cell.js';",
            '',
            '',
        ].join('\n');
        const oldBody = indentBody([
            'const rows: Row[] = items.map(format);',
            'const cell: Cell = rows[0];',
            'console.log(rows, cell);',
        ]);
        const base = {
            prefix: oldImports,
            oldBody,
        };
        const helperPaths = [
            'src/b.ts',
            'src/sub/b.ts',
        ] as const;

        const [
            sibling,
            nested,
        ] = [
            buildBlockScenario({
                ...base,
                helperSuffix: '\nexport const after = 1;\n',
            }),
            buildBlockScenario({
                ...base,
                helperDir: 'sub/',
            }),
        ].map((scenario, index) => {
            return runScenario({
                ...scenario,
                committedPaths: [helperPaths[index] || ''],
            }).committed.flatMap((text) => text.split('\n'));
        });

        assert.deepEquals(
            {
                sibling,
                nested,
            },
            {
                sibling: [
                    "import {type Row} from './row.js';",
                    "import {format} from './format.js';",
                    "import {type Cell} from './cell.js';",
                    '',
                    '// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/a.ts:6-8.',
                    'export function helper({items}: {items: string[]}) {',
                    '    const rows: Row[] = items.map(format);',
                    '    const cell: Cell = rows[0];',
                    '    console.log(rows, cell);',
                    '}',
                ],
                nested: [
                    "import {type Row} from '../row.js';",
                    "import {format} from '../format.js';",
                    "import {type Cell} from '../cell.js';",
                    '',
                    '// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/a.ts:6-8.',
                    'export function helper({items}: {items: string[]}) {',
                    '    const rows: Row[] = items.map(format);',
                    '    const cell: Cell = rows[0];',
                    '    console.log(rows, cell);',
                    '}',
                ],
            },
        );
    });

    it('writes default, namespace, and aliased imports the moved block needs in their original form', () => {
        const [committed] = runScenario({
            ...buildBlockScenario({
                prefix: [
                    "import path from 'node:path';",
                    "import * as ns from './ns.js';",
                    "import {original as alias} from './alias.js';",
                    '',
                    '',
                ].join('\n'),
                oldBody: indentBody(['console.log(path.join(...items), ns.value, alias);']),
            }),
            committedPaths: ['src/b.ts'],
        }).committed.map((text) => text.split('\n'));

        assert.deepEquals(committed, [
            "import path from 'node:path';",
            "import * as ns from './ns.js';",
            "import {original as alias} from './alias.js';",
            '',
            '// REVIEW NOTE: 1 location uses this function. Body moved unchanged from src/a.ts:6-6.',
            'export function helper({items}: {items: string[]}) {',
            '    console.log(path.join(...items), ns.value, alias);',
            '}',
        ]);
    });

    it('leaves alone a function removed by the PR and a new function with a one-line body', () => {
        const outcome = runScenario({
            before: {
                'src/a.ts': 'export function gone() {\n    console.log(1);\n}\n',
            },
            after: {
                'src/a.ts': 'export function tiny() { return 1; }\n',
            },
        });

        assert.deepEquals(summarizeOutcome(outcome), []);
    });

    it('moves code into a new function declared in the same file', () => {
        const outcome = runScenario({
            before: {
                'src/a.ts':
                    'export function run(items: string[]) {\n    console.log(1);\n    console.log(2);\n    console.log(3);\n    console.log(items);\n}\n',
            },
            after: {
                'src/a.ts':
                    'export function helper({items}: {items: string[]}) {\n    return items.length;\n}\n\nexport function run(items: string[]) {\n    console.log(1);\n    console.log(2);\n    console.log(3);\n    helper({items});\n}\n',
            },
        });

        assert.deepEquals(summarizeOutcome(outcome), [
            "1 old lines from src/a.ts:5-5 moved into src/a.ts with the PR's signature",
        ]);
    });

    it('moves the old lines of the first change when a blank line separates two changes', () => {
        const outcome = runScenario({
            before: {
                'src/a.ts':
                    "export function run(items: string[]) {\n    console.log('a');\n\n    console.log(items);\n}\n",
            },
            after: {
                'src/a.ts':
                    "import {helper} from './b.js';\n\nexport function run(items: string[]) {\n    console.log('b');\n\n    helper({items});\n}\n",
                'src/b.ts':
                    'export function helper({items}: {items: string[]}) {\n    console.log(items);\n}\n',
            },
        });

        assert.deepEquals(summarizeOutcome(outcome), ['3 old lines from src/a.ts:2-4']);
    });

    it('does not move the same old lines into two new functions', () => {
        const outcome = runScenario({
            before: {
                'src/a.ts':
                    'export function run(items: string[]) {\n    console.log(items);\n    console.log(items.length);\n}\n',
            },
            after: {
                'src/a.ts':
                    "import {first, second} from './b.js';\n\nexport function run(items: string[]) {\n    first({items});\n    second({items});\n}\n",
                'src/b.ts':
                    'export function first({items}: {items: string[]}) {\n    console.log(items);\n}\n\nexport function second({items}: {items: string[]}) {\n    console.log(items.length);\n}\n',
            },
        });

        assert.deepEquals(summarizeOutcome(outcome), [
            'second: src/a.ts:4: removed lines already moved elsewhere',
            'first: 2 old lines from src/a.ts:2-3',
        ]);
    });

    it('moves only the largest of several call sites whose old code differs', () => {
        function callerFile({count, isNew}: Readonly<{count: number; isNew: boolean}>) {
            return createArray(count, (index) => {
                const call = isNew
                    ? 'helper({items});'
                    : `console.log(items${'.length'.repeat(index)});`;
                return `export function run${index}(items: string[]) {\n    ${call}\n${index === 0 && !isNew ? '    console.log(0);\n' : ''}}\n`;
            }).join('\n');
        }
        const helperFile =
            'export function helper({items}: {items: string[]}) {\n    console.log(items);\n}\n';

        const outcomes = [
            2,
            3,
        ].map((count) => {
            return summarizeOutcome(
                runScenario({
                    before: {
                        'src/a.ts': callerFile({
                            count,
                            isNew: false,
                        }),
                    },
                    after: {
                        'src/a.ts': `import {helper} from './b.js';\n\n${callerFile({
                            count,
                            isNew: true,
                        })}`,
                        'src/b.ts': helperFile,
                    },
                }),
            );
        });

        assert.deepEquals(outcomes, [
            ['2 old lines from src/a.ts:2-3; 1 differing call site left for review'],
            ['2 old lines from src/a.ts:2-3; 2 differing call sites left for review'],
        ]);
    });

    it('moves a block that follows a closed block statement', () => {
        const guard = [
            'if (items.length) {',
            "    console.log('guard');",
            '}',
        ];
        const outcome = runScenario(
            buildBlockScenario({
                oldBody: indentBody([
                    ...guard,
                    'console.log(items);',
                ]),
                newBody: indentBody([
                    ...guard,
                    'helper({items});',
                ]),
            }),
        );

        assert.deepEquals(summarizeOutcome(outcome), ['1 old lines from src/a.ts:5-5']);
    });

    it('counts one call site once when two changes merge into the same region', () => {
        const outcome = runScenario(
            buildBlockScenario({
                oldBody: indentBody([
                    'console.log(items);',
                    '',
                    'console.log(items);',
                ]),
                newBody: indentBody([
                    'helper({items});',
                    '',
                    'helper({items});',
                ]),
            }),
        );

        assert.deepEquals(summarizeOutcome(outcome), ['3 old lines from src/a.ts:2-4']);
    });

    it('commits through runRules', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/report.ts': `export function renderReport(rows: Row[], config: Config) {
    const totals = buildTotals(rows, config.rounding);

    return totals.map((total) => total.label);
}
`,
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/report.ts': `export function renderReport(rows: Row[], config: Config) {
    const summary = summarizeRows(rows, config);

    return summary.labels;
}

export function summarizeRows(rows: Row[], config: Config) {
    const totals = buildTotals(rows, config.rounding);

    return {labels: totals.map((total) => total.label)};
}
`,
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
                        rules: [newFunctionMovesRule],
                    },
                ],
            });

            assert.deepEquals(
                {
                    ruleNames: result.ruleCommits.map((ruleCommit) => ruleCommit.ruleName),
                    log: repo.log(),
                },
                {
                    ruleNames: [newFunctionMovesRule.name],
                    log: [
                        'Commit function bodies moved into new functions',
                        'base',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});
