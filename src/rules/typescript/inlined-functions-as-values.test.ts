// cspell:words dedented

import {assert} from '@augment-vir/assert';
import {
    awaitedBlockingMap,
    getObjectTypedEntries,
    getObjectTypedKeys,
    mapObjectValues,
    typedObjectFromEntries,
} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
import {join} from 'node:path';
import {createTestRepo, type TestRepo} from '../../git/test-repo.mock.js';
import {inlinedFunctionsAsValuesRule} from './inlined-functions-as-values.js';
import {inlinedFunctionsRule} from './inlined-functions.js';

const moveCommit = 'Commit inlined functions moved to their call site';
const valueCommit = 'Commit inlined functions called where they are declared';

const loanBefore = `import {awaitedForEach} from '@augment-vir/common';
import {readStats} from './storage.js';

/** Whether the loan is untouched since its last renewal. */
async function isLoanUntouched({
    context,
    loan,
}: {
    context: {log: (message: string) => void};
    loan: {id: string; newestRenewalAt?: number};
}): Promise<boolean> {
    if (!loan.newestRenewalAt) {
        return true;
    }

    const stats = await readStats(loan.id);
    context.log(loan.id);

    return !!stats && stats.modified > loan.newestRenewalAt;
}

export async function run(
    context: {log: (message: string) => void},
    loans: {id: string; newestRenewalAt?: number}[],
) {
    await awaitedForEach(loans, async (loan) => {
        if (await isLoanUntouched({context, loan})) {
            console.log('renew', loan.id);
        }
    });
}
`;

const loanAfter = `import {awaitedForEach} from '@augment-vir/common';
import {readStats} from './storage.js';

export async function run(
    context: {log: (message: string) => void},
    loans: {id: string; newestRenewalAt?: number}[],
) {
    await awaitedForEach(loans, async (loan) => {
        const stats = loan.newestRenewalAt ? await readStats(loan.id) : undefined;
        context.log(loan.id);

        if (!loan.newestRenewalAt || (!!stats && stats.modified > loan.newestRenewalAt)) {
            console.log('renew', loan.id);
        }
    });
}
`;

const loanCommitted = `import {awaitedForEach} from '@augment-vir/common';
import {readStats} from './storage.js';

export async function run(
    context: {log: (message: string) => void},
    loans: {id: string; newestRenewalAt?: number}[],
) {
    await awaitedForEach(loans, async (loan) => {
        // REVIEW NOTE: isLoanUntouched was moved here from its top-level declaration. It is now a function called right where it is declared, with its parameters dropped because its one call passed variables of the same names. The rest of the diff inlines it into its one use below.
        /** Whether the loan is untouched since its last renewal. */
        const isLoanUntouched = await (async () => {
            if (!loan.newestRenewalAt) {
                return true;
            }

            const stats = await readStats(loan.id);
            context.log(loan.id);

            return !!stats && stats.modified > loan.newestRenewalAt;
        })();
        if (isLoanUntouched) {
            console.log('renew', loan.id);
        }
    });
}`;

const statusBefore = `type Order = {id: string; cancelled: boolean; shipped: boolean};

function describeStatus(order: Order) {
    if (order.cancelled) {
        return 'cancelled';
    }
    return order.shipped ? 'shipped' : 'pending';
}

export function render(orders: Order[]) {
    return orders.map((order) => {
        const label = describeStatus(order);
        return \`\${order.id}: \${label}\`;
    });
}
`;

const statusAfter = `type Order = {id: string; cancelled: boolean; shipped: boolean};

export function render(orders: Order[]) {
    return orders.map((order) => {
        let label = order.shipped ? 'shipped' : 'pending';
        if (order.cancelled) {
            label = 'cancelled';
        }
        return \`\${order.id}: \${label}\`;
    });
}
`;

const statusCommitted = `type Order = {id: string; cancelled: boolean; shipped: boolean};

export function render(orders: Order[]) {
    return orders.map((order) => {
        // REVIEW NOTE: describeStatus was moved here from its top-level declaration. It is now a function called right where it is declared, with its parameters dropped because its one call passed variables of the same names. The rest of the diff inlines it into its one use below.
        const describeStatus = (() => {
            if (order.cancelled) {
                return 'cancelled';
            }
            return order.shipped ? 'shipped' : 'pending';
        })();
        const label = describeStatus;
        return \`\${order.id}: \${label}\`;
    });
}`;

const pendingBefore = `type Job = {read: () => {status: string; attempts: number}; step: () => void};

function isPending({job}: {job: Job}) {
    const state = job.read();
    return state.status === 'pending' && state.attempts < 3;
}

export function drain(job: Job) {
    while (isPending({job})) {
        job.step();
    }
}
`;

const pendingAfter = `type Job = {read: () => {status: string; attempts: number}; step: () => void};

export function drain(job: Job) {
    while (true) {
        const state = job.read();
        if (!(state.status === 'pending' && state.attempts < 3)) {
            break;
        }
        job.step();
    }
}
`;

const recordBefore = `import {handleError} from './errors.js';

/** Records the failed renewal so the next run retries the loan. */
async function recordRenewalFailure({
    libraryClient,
    book,
    loanId,
}: Readonly<{
    libraryClient: Readonly<LibraryClient>;
    book: Readonly<Book>;
    loanId: Loan['id'];
}>): Promise<void> {
    try {
        await libraryClient.database.loan.update({
            where: {id: loanId, closedAt: null},
            data: {renewalFailedAt: {push: getNowInIsoString()}},
            select: {id: true},
        });
    } catch (error) {
        handleError(ensureErrorAndPrependMessage(error, 'Failed to record loan renewal failure.'), {
            tags: {bookId: book.id, branchId: book.shelf.branchId},
        });
    }
}

export async function runLoanRenewal({
    libraryClient,
    book,
    loan,
}: Readonly<{
    libraryClient: Readonly<LibraryClient>;
    book: Readonly<Book>;
    loan: Readonly<Loan>;
}>): Promise<void> {
    try {
        await renewAtDesk(loan);
    } catch (error) {
        handleError(error);
        await recordRenewalFailure({libraryClient, book, loanId: loan.id});
    }
}
`;

const recordAfter = `import {handleError} from './errors.js';

export async function runLoanRenewal({
    libraryClient,
    book,
    loan,
}: Readonly<{
    libraryClient: Readonly<LibraryClient>;
    book: Readonly<Book>;
    loan: Readonly<Loan>;
}>): Promise<void> {
    try {
        await renewAtDesk(loan);
    } catch (error) {
        handleError(error);
        try {
            await libraryClient.database.loan.update({
                where: {id: loan.id, closedAt: null},
                data: {renewalFailedAt: {push: getNowInIsoString()}},
                select: {id: true},
            });
        } catch (recordError) {
            handleError(ensureErrorAndPrependMessage(recordError, 'Failed to record loan renewal failure.'), {
                tags: {bookId: book.id, branchId: book.shelf.branchId},
            });
        }
    }
}
`;

const recordCommitted = `import {handleError} from './errors.js';

export async function runLoanRenewal({
    libraryClient,
    book,
    loan,
}: Readonly<{
    libraryClient: Readonly<LibraryClient>;
    book: Readonly<Book>;
    loan: Readonly<Loan>;
}>): Promise<void> {
    try {
        await renewAtDesk(loan);
    } catch (error) {
        handleError(error);
        // REVIEW NOTE: recordRenewalFailure was moved here from its top-level declaration. It is now a function called right where it is declared, with its parameters dropped and what its one call passed written in their place (loan.id for loanId), in place of its one call. The rest of the diff inlines it here.
        /** Records the failed renewal so the next run retries the loan. */
        await (async () => {
            try {
                await libraryClient.database.loan.update({
                    where: {id: loan.id, closedAt: null},
                    data: {renewalFailedAt: {push: getNowInIsoString()}},
                    select: {id: true},
                });
            } catch (error) {
                handleError(ensureErrorAndPrependMessage(error, 'Failed to record loan renewal failure.'), {
                    tags: {bookId: book.id, branchId: book.shelf.branchId},
                });
            }
        })();
    }
}`;

function readCommitted(repo: TestRepo) {
    return repo.git
        .run([
            'show',
            'HEAD:src/file.ts',
        ])
        .trimEnd();
}

function readFixture(name: string) {
    return readFileSync(
        join(import.meta.dirname, 'inlined-functions-as-values.fixtures', `${name}.txt`),
        'utf8',
    );
}

async function runRule({
    repo,
    rule,
}: Readonly<{repo: TestRepo; rule: typeof inlinedFunctionsRule}>) {
    return await rule.run({
        git: repo.git,
        reviewBase: repo.git
            .run([
                'rev-parse',
                'HEAD',
            ])
            .trim(),
        excludePathspecs: [],
    });
}

/**
 * Commits `before` as the base, writes `after` as the PR, and runs the inlined functions rule on
 * it.
 */
async function moveInlinedFunction({before, after}: Readonly<{before: string; after: string}>) {
    const repo = createUnmovedRepo({
        before,
        after,
    });
    await runRule({
        repo,
        rule: inlinedFunctionsRule,
    });
    assert.deepEquals(repo.log(), [
        moveCommit,
        'base',
    ]);
    return repo;
}

async function runValueRule(repo: TestRepo) {
    return (
        (await runRule({
            repo,
            rule: inlinedFunctionsAsValuesRule,
        })) || []
    );
}

/** Commits `before` as the base and writes `after` as the PR, without running any rule. */
function createUnmovedRepo({before, after}: Readonly<{before: string; after: string}>) {
    const repo = createTestRepo();
    repo.write({
        'src/file.ts': before,
    });
    repo.commitAll('base');
    repo.write({
        'src/file.ts': after,
    });
    return repo;
}

const loanKeepsParamsCommitted = `import {awaitedForEach} from '@augment-vir/common';
import {readStats} from './storage.js';

export async function run(
    context: {log: (message: string) => void},
    loans: {id: string; newestRenewalAt?: number}[],
) {
    await awaitedForEach(loans, async (item) => {
        // REVIEW NOTE: isLoanUntouched was moved here from its top-level declaration and is now an arrow called in place at its use. The rest of the diff inlines it here.
        /** Whether the loan is untouched since its last renewal. */
        if (await (async ({
            context,
            loan,
        }: {
            context: {log: (message: string) => void};
            loan: {id: string; newestRenewalAt?: number};
        }): Promise<boolean> => {
            if (!loan.newestRenewalAt) {
                return true;
            }

            const stats = await readStats(loan.id);
            context.log(loan.id);

            return !!stats && stats.modified > loan.newestRenewalAt;
        })({context, loan: toLoan(item)})) {
            console.log('renew', loan.id);
        }
    });
}`;

const andSideCommitted = `import {awaitedForEach} from '@augment-vir/common';
import {readStats} from './storage.js';

export async function run(
    context: {log: (message: string) => void},
    loans: {id: string; newestRenewalAt?: number}[],
) {
    await awaitedForEach(loans, async (loan) => {
        // REVIEW NOTE: isLoanUntouched was moved here from its top-level declaration and is now an arrow called in place at its use, with its parameters dropped because its one call passed variables of the same names. The rest of the diff inlines it here.
        /** Whether the loan is untouched since its last renewal. */
        if (loan.id && (await (async (): Promise<boolean> => {
            if (!loan.newestRenewalAt) {
                return true;
            }

            const stats = await readStats(loan.id);
            context.log(loan.id);

            return !!stats && stats.modified > loan.newestRenewalAt;
        })())) {
            console.log('renew', loan.id);
        }
    });
}`;

const loopCommitted = `type Job = {read: () => {status: string; attempts: number}; step: () => void};

export function drain(job: Job) {
    // REVIEW NOTE: isPending was moved here from its top-level declaration and is now an arrow called in place at its use, with its parameters dropped because its one call passed variables of the same names. The rest of the diff inlines it here.
    while ((() => {
        const state = job.read();
        return state.status === 'pending' && state.attempts < 3;
    })()) {
        job.step();
    }
}`;

const collisionBefore = `type Order = {id: string; cancelled: boolean; shipped: boolean};

export function render(order: Order, describeStatus: boolean) {
    // REVIEW NOTE: describeStatus was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
    function describeStatus(order: Order) {
        if (order.cancelled) {
            return 'cancelled';
        }
        return order.shipped ? 'shipped' : 'pending';
    }
    const label = describeStatus(order);
    return \`\${order.id}: \${label}\`;
}
`;

const collisionAfter = `type Order = {id: string; cancelled: boolean; shipped: boolean};

export function render(order: Order, describeStatus: boolean) {
    const label = order.cancelled ? 'cancelled' : order.shipped ? 'shipped' : 'pending';
    return describeStatus ? \`\${order.id}: \${label}\` : order.id;
}
`;

const collisionCommitted = `type Order = {id: string; cancelled: boolean; shipped: boolean};

export function render(order: Order, describeStatus: boolean) {
    // REVIEW NOTE: describeStatus was moved here from its top-level declaration. It is now a function called right where it is declared, with its parameters dropped because its one call passed variables of the same names. It is named describeStatus2 because describeStatus already names a parameter of the function it sits in. The rest of the diff inlines it into its one use below.
    const describeStatus2 = (() => {
        if (order.cancelled) {
            return 'cancelled';
        }
        return order.shipped ? 'shipped' : 'pending';
    })();
    const label = describeStatus2;
    return \`\${order.id}: \${label}\`;
}`;

const leftAloneBefore = `export function summarize(items: string[], counter: {count: number}) {
    // REVIEW NOTE: bump was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
    function bump() {
        return this.count + 1;
    }
    // REVIEW NOTE: joinAll was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
    function joinAll() {
        return [...arguments].join(',');
    }
    // REVIEW NOTE: countDown was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
    function countDown(remaining: number): number {
        return remaining > 0 ? countDown(remaining - 1) : 0;
    }
    return [bump.call(counter), joinAll(...items), countDown(items.length)];
}
`;

const leftAloneAfter = `export function summarize(items: string[], counter: {count: number}) {
    return [counter.count + 1, items.join(','), 0];
}
`;

const alreadyArrowsBefore = `export function collect(messages: string[], log: (line: string) => void) {
    const lines = [
        'start',
        // REVIEW NOTE: describeAll was moved here from its top-level declaration. The rest of the diff inlines it into its one use below.
        ...((): string[] => {
            return messages.map((message) => message.trim());
        })(),
    ];
    // REVIEW NOTE: logEach was moved here from its top-level declaration. The rest of the diff inlines it into its one use below.
    lines.flatMap((message: string) => {
        log(message);
        return [message];
    });
    // REVIEW NOTE: countLines was moved here from its top-level declaration. The rest of the diff inlines it into its one use below.
    const total = (() => {
        return lines.length;
    })();
    return total;
}
`;

const alreadyArrowsAfter = `export function collect(messages: string[], log: (line: string) => void) {
    const lines = ['start', ...messages.map((message) => message.trim())];
    lines.forEach((message) => log(message));
    return lines.length;
}
`;

describe(inlinedFunctionsAsValuesRule.name, () => {
    it('turns isLoanUntouched into an awaited immediately-called function and its call into the value', async () => {
        const repo = await moveInlinedFunction({
            before: loanBefore,
            after: loanAfter,
        });
        try {
            const workingTree = repo.snapshotWorkingTree();

            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                    workingTree: repo.snapshotWorkingTree(),
                    staged: repo.stagedFiles(),
                },
                {
                    log: [
                        valueCommit,
                        moveCommit,
                        'base',
                    ],
                    committed: loanCommitted,
                    workingTree,
                    staged: [],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('keeps an awaited call awaiting when the async function body has no await', async () => {
        const repo = await moveInlinedFunction({
            before: `async function isReady(id: string) {
    const key = id.trim();
    return Promise.resolve(key === 'a');
}

export async function run(id: string) {
    if (await isReady(id)) {
        return 1;
    }
    return 2;
}
`,
            after: `export async function run(id: string) {
    const key = id.trim();
    if (await Promise.resolve(key === 'a')) {
        return 1;
    }
    return 2;
}
`,
        });

        try {
            await runValueRule(repo);

            assert.deepEquals(
                readCommitted(repo).includes('const isReady = await (async () => {'),
                true,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('converts nothing more on a second run', async () => {
        const repo = await moveInlinedFunction({
            before: loanBefore,
            after: loanAfter,
        });
        try {
            await runValueRule(repo);

            await runValueRule(repo);

            assert.deepEquals(repo.log(), [
                valueCommit,
                moveCommit,
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('collapses a call spread over several lines into the value', async () => {
        const repo = await moveInlinedFunction({
            before: loanBefore.replace(
                'if (await isLoanUntouched({context, loan})) {',
                'if (\n            await isLoanUntouched({\n                context,\n                loan,\n            })\n        ) {',
            ),
            after: loanAfter,
        });

        try {
            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                },
                {
                    log: [
                        valueCommit,
                        moveCommit,
                        'base',
                    ],
                    committed: loanCommitted.replace(
                        'if (isLoanUntouched) {',
                        'if (\n            isLoanUntouched\n        ) {',
                    ),
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('turns a synchronous function into an immediately-called function without await', async () => {
        const repo = await moveInlinedFunction({
            before: statusBefore,
            after: statusAfter,
        });

        try {
            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                },
                {
                    log: [
                        valueCommit,
                        moveCommit,
                        'base',
                    ],
                    committed: statusCommitted,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('writes the function as an arrow at its call, keeping its parameters, when an argument does more than read a variable', async () => {
        const repo = await moveInlinedFunction({
            before: loanBefore.replace(
                'async (loan) => {\n        if (await isLoanUntouched({context, loan}))',
                'async (item) => {\n        if (await isLoanUntouched({context, loan: toLoan(item)}))',
            ),
            after: loanAfter.replace(
                'async (loan) => {',
                'async (item) => {\n        const loan = toLoan(item);',
            ),
        });

        try {
            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                },
                {
                    log: [
                        valueCommit,
                        moveCommit,
                        'base',
                    ],
                    committed: loanKeepsParamsCommitted,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('calls recordRenewalFailure in place of its call statement in the catch block, writing loan.id where it read loanId', async () => {
        const repo = await moveInlinedFunction({
            before: recordBefore,
            after: recordAfter,
        });
        try {
            const workingTree = repo.snapshotWorkingTree();

            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                    workingTree: repo.snapshotWorkingTree(),
                    staged: repo.stagedFiles(),
                },
                {
                    log: [
                        valueCommit,
                        moveCommit,
                        'base',
                    ],
                    committed: recordCommitted,
                    workingTree,
                    staged: [],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('renames a local in the body that would hide the variable a substituted argument reads', async () => {
        const repo = await moveInlinedFunction({
            before: recordBefore
                .replace(
                    '    } catch (error) {\n        handleError(ensure',
                    '    } catch (loan) {\n        handleError(ensure',
                )
                .replace(
                    "ensureErrorAndPrependMessage(error, 'Failed",
                    "ensureErrorAndPrependMessage(loan, 'Failed",
                ),
            after: recordAfter,
        });

        try {
            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                },
                {
                    log: [
                        valueCommit,
                        moveCommit,
                        'base',
                    ],
                    committed: recordCommitted
                        .replace(
                            'in place of its one call. The rest',
                            'in place of its one call. Inside it, loan is renamed to loan2 so it does not hide what its call passed. The rest',
                        )
                        .replace('            } catch (error) {', '            } catch (loan2) {')
                        .replace(
                            "ensureErrorAndPrependMessage(error, 'Failed",
                            "ensureErrorAndPrependMessage(loan2, 'Failed",
                        ),
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('names the value with a number when the function it sits in has a parameter of the same name', async () => {
        const repo = createUnmovedRepo({
            before: collisionBefore,
            after: collisionAfter,
        });

        try {
            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                },
                {
                    log: [
                        valueCommit,
                        'base',
                    ],
                    committed: collisionCommitted,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('writes the real createStagedBakeNotes as an arrow called in place at its spread in the alerts array, and describeBakeStages as the arrow in its .flatMap slot', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/file.ts': readFixture('base'),
            });
            repo.commitAll('base');
            repo.write({
                'src/file.ts': readFixture('pr'),
            });
            await runRule({
                repo,
                rule: inlinedFunctionsRule,
            });
            repo.write({
                'src/file.ts': readFixture('moved'),
            });
            repo.commitAll(moveCommit);
            repo.write({
                'src/file.ts': readFixture('pr'),
            });

            await runValueRule(repo);
            await runValueRule(repo);
            await runValueRule(repo);

            const committed = readCommitted(repo);
            const lines = committed.split('\n');
            const spreadAt = lines.indexOf('        ...(() => {');
            const providerAt = lines.indexOf('        ...createSubstituteNotes({');
            const hunkStarts = [
                ...repo.git
                    .run([
                        'diff',
                        '-U0',
                    ])
                    .matchAll(/^@@ -(\d+)/gm),
            ].map((match) => Number(match[1]));
            assert.deepEquals(repo.log(), [
                valueCommit,
                valueCommit,
                moveCommit,
                'base',
            ]);
            assert.strictEquals(committed, readFixture('expected').trimEnd());
            assert.matches(
                lines[spreadAt - 5] || '',
                /^ {8}\/\/ REVIEW NOTE: createStagedBakeNotes was moved here/,
            );
            assert.strictEquals(lines[spreadAt - 6], '        }),');
            assert.isTrue(providerAt > spreadAt);
            assert.mismatches(committed, /function (createStagedBakeNotes|describeBakeStages)\b/);
            stripTypeScriptTypes(committed);
            assert.isLengthAtLeast(hunkStarts, 1);
            assert.isTrue(
                hunkStarts.every((start) => start - 1 >= spreadAt - 5 && start - 1 < providerAt),
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a function as the inlined functions rule left it when its body reads this or arguments or calls itself', async () => {
        const repo = createUnmovedRepo({
            before: leftAloneBefore,
            after: leftAloneAfter,
        });

        try {
            assert.deepEquals(
                {
                    notes: await runValueRule(repo),
                    log: repo.log(),
                },
                {
                    notes: [
                        'src/file.ts: bump left as a function: its body reads this or arguments.',
                        'src/file.ts: joinAll left as a function: its body reads this or arguments.',
                        'src/file.ts: countDown left as a function: it has 2 references in its block, not one.',
                    ],
                    log: ['base'],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves alone a function already written as an arrow at its use, called in place or passed by name', async () => {
        const repo = createUnmovedRepo({
            before: alreadyArrowsBefore,
            after: alreadyArrowsAfter,
        });

        try {
            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                },
                {
                    log: ['base'],
                    committed: alreadyArrowsBefore.trimEnd(),
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('writes the function as an arrow called in place when its call only runs on one side of &&', async () => {
        const repo = await moveInlinedFunction({
            before: loanBefore.replace(
                'if (await isLoanUntouched({context, loan}))',
                'if (loan.id && (await isLoanUntouched({context, loan})))',
            ),
            after: loanAfter,
        });

        try {
            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                },
                {
                    log: [
                        valueCommit,
                        moveCommit,
                        'base',
                    ],
                    committed: andSideCommitted,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('writes the function as an arrow called in place in a loop condition', async () => {
        const repo = await moveInlinedFunction({
            before: pendingBefore,
            after: pendingAfter,
        });

        try {
            await runValueRule(repo);

            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo),
                },
                {
                    log: [
                        valueCommit,
                        moveCommit,
                        'base',
                    ],
                    committed: loopCommitted,
                },
            );
        } finally {
            repo.cleanup();
        }
    });
});

enum Outcome {
    Value = 'value',
    Arrow = 'arrow',
    Untouched = 'untouched',
}

function reviewNote(name: string) {
    return `// REVIEW NOTE: ${name} was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.`;
}

const syncFunction = [
    'function f(a: number) {',
    '    return a + 1;',
    '}',
];

const asyncAwaitingFunction = [
    'async function f(a: number) {',
    '    return await log(a);',
    '}',
];

const asyncPlainFunction = [
    'async function f(a: number) {',
    '    return a;',
    '}',
];

const totalFunction = [
    'function f() {',
    '    return total + 1;',
    '}',
];

const objectFunction = [
    'function f({a, b}: {a: number; b: number}) {',
    '    return a + b;',
    '}',
];

function indentLines(lines: ReadonlyArray<string>) {
    return lines.map((line) => `    ${line}`);
}

/** A source with `declaration` under its note, then `use`, inside one function. */
function inRun({
    declaration = syncFunction,
    use,
    before = [],
}: Readonly<{
    declaration?: ReadonlyArray<string>;
    use: ReadonlyArray<string>;
    before?: ReadonlyArray<string>;
}>) {
    return [
        'export async function run(a: number, b: number, ok: boolean, list: number[], log: (value: unknown) => unknown) {',
        ...indentLines(before),
        `    ${reviewNote('f')}`,
        ...indentLines(declaration),
        ...indentLines(use),
        '}',
        '',
    ].join('\n');
}

/** Same as `inRun` with every function wrapped in a note at the top level of the file. */
function atTopLevel({
    declaration = syncFunction,
    use,
}: Readonly<{declaration?: ReadonlyArray<string>; use: ReadonlyArray<string>}>) {
    return [
        reviewNote('f'),
        ...declaration,
        ...use,
    ].join('\n');
}

function withParameterAssignment(expression: string) {
    return inRun({
        declaration: [
            'function f(a: number) {',
            `    return ${expression};`,
            '}',
        ],
        use: ['const r = f(a);'],
    });
}

async function findOutcome(source: string) {
    const repo = createUnmovedRepo({
        before: source,
        after: `${source}\n// edit\n`,
    });
    try {
        const notes = await runValueRule(repo);
        const committed = readCommitted(repo);
        return {
            outcome: committed.includes('called right where it is declared')
                ? Outcome.Value
                : committed.includes('is now an arrow')
                  ? Outcome.Arrow
                  : Outcome.Untouched,
            /** Why each function stayed a function. */
            reasons: notes.map((note) => note.replace(/^.+? left as a function: /, '')),
        };
    } finally {
        repo.cleanup();
    }
}

const valueScenarios: Record<string, string> = {
    'a parameter compared by less or equal': withParameterAssignment('a <= 2'),
    'a parameter compared by greater or equal': withParameterAssignment('a >= 2'),
    'a parameter compared by equality': withParameterAssignment('a == 2'),
    'a parameter compared by less': withParameterAssignment('a < 2'),
    'a parameter at the end of its body': inRun({
        declaration: [
            'function f(a: number) {',
            '    return a',
            '}',
        ],
        use: ['const r = f(a);'],
    }),
    'a parameter named in an arrow': withParameterAssignment('list.map((item) => a)'),
    'a function at the top level called as a statement at the end of the file': atTopLevel({
        use: ['f(a);'],
    }),
    'a call that is the whole statement': inRun({
        use: ['f(a);'],
    }),
    'a call assigned to a name': inRun({
        use: ['const r = f(a);'],
    }),
    'a call reassigned': inRun({
        use: ['b = f(a);'],
    }),
    'a call in an if': inRun({
        use: [
            'if (f(a)) {',
            '    log(1);',
            '}',
        ],
    }),
    'a call in the else of an if': [
        'export function run(a: number, ok: boolean) {',
        '    if (ok) {',
        '        return 1;',
        '    } else {',
        `        ${reviewNote('f')}`,
        '        function f(a: number) {',
        '            return a;',
        '        }',
        '        const r = f(a);',
        '        return r;',
        '    }',
        '}',
        '',
    ].join('\n'),
    'a property argument': inRun({
        use: ['const r = f(list.length);'],
    }),
    'an optional property argument': inRun({
        use: ['const r = f(list?.length);'],
    }),
    'two arguments the body shadows': inRun({
        declaration: [
            'function f(a: number, c: number) {',
            '    const b = 1;',
            '    const d = 2;',
            '    return a + c + b + d;',
            '}',
        ],
        use: ['const r = f(b, d);'],
    }),
    'shadowed names used as object keys and shorthand': inRun({
        declaration: [
            'function f(a: number) {',
            '    const b = 1;',
            '    const first = {b, a, other: b};',
            '    const second = {b: 3, a: 4};',
            '    const {a: renamed, ...rest} = first;',
            '    return [first, second, renamed, rest, log(b, a)];',
            '}',
        ],
        use: ['const r = f(b);'],
    }),
    'an object parameter with matching names': inRun({
        declaration: objectFunction,
        use: ['const r = f({a, b});'],
    }),
    'an object parameter with a trailing comma': inRun({
        declaration: objectFunction,
        use: ['const r = f({a, b: list.length},);'],
    }),
    'a single-name arrow': inRun({
        declaration: [
            'const f = async (a: number): Promise<number> => {',
            '    return await log(a);',
            '};',
        ],
        use: ['const r = await f(a);'],
    }),
    'a bare-name arrow': inRun({
        declaration: [
            'const f = a => {',
            '    return a;',
            '};',
        ],
        use: ['const r = f(b);'],
    }),
    'a typed return with brackets': inRun({
        declaration: [
            'function f(a: number): Array<{value: number}> {',
            '    return [{value: a}];',
            '}',
        ],
        use: ['const r = f(a);'],
    }),
    'a note without the sentence about the rest of the diff': inRun({
        use: ['const r = f(a);'],
    }).replace(' The rest of the diff inlines it into its one call below.', ''),
    'a method-like shorthand next to a renamed local': inRun({
        declaration: [
            'function f(a: number) {',
            '    const b = 1;',
            '    const methods = {a() { return b; }, b};',
            '    return [methods, a, {a}];',
            '}',
        ],
        use: ['const r = f(b);'],
    }),
};

const arrowScenarios: Record<string, string> = {
    'a function at the top level called in an expression': atTopLevel({
        use: ['const r = ok && f(a);'],
    }),
    'a call statement without its semicolon': inRun({
        use: [
            'f(a)',
            'log(1);',
        ],
    }),
    'a call statement followed by another on its line': inRun({
        use: ['f(a); log(1);'],
    }),
    'a call destructured': inRun({
        use: ['const {r} = f(a);'],
    }),
    'a call assigned with a type': inRun({
        use: ['const r: number = f(a);'],
    }),
    'a call assigned to a parameter name': inRun({
        use: ['const a = f(a);'],
    }),
    'a call in another call': inRun({
        use: ['log(f(a));'],
    }),
    'a call after a different await': inRun({
        use: [
            'if ((await log(1)) && f(a)) {',
            '    log(2);',
            '}',
        ],
    }),
    'an argument that is a call': inRun({
        use: ['const r = f(log(a));'],
    }),
    'an argument that is typeof': inRun({
        use: ['const r = f(typeof a);'],
    }),
    'too many arguments': inRun({
        use: ['const r = f(a, b);'],
    }),
    'a function passed by name': inRun({
        use: ['list.map(f);'],
    }),
    'a function passed by name among others': inRun({
        use: ['log(a, f, b);'],
    }),
    'an argument the body shadows': inRun({
        declaration: [
            'function f(a: number) {',
            '    const b = 1;',
            '    return a + b;',
            '}',
        ],
        use: [
            'const b2 = 0;',
            'const r = f(b);',
        ],
    }),
    'an argument the body shadows with var': inRun({
        declaration: [
            'function f(a: number) {',
            '    var b = 1;',
            '    return a + b;',
            '}',
        ],
        use: ['const r = f(b);'],
    }),
    'a parameter inside a template literal': inRun({
        declaration: [
            'function f(a: number) {',
            '    return `${a}`;',
            '}',
        ],
        use: ['const r = f(b);'],
    }),
    'an object parameter given a variable': inRun({
        declaration: objectFunction,
        use: ['const r = f(list);'],
    }),
    'an object parameter given an extra argument': inRun({
        declaration: objectFunction,
        use: ['const r = f({a, b}, 1);'],
    }),
    'an object parameter given a call': inRun({
        declaration: objectFunction,
        use: ['const r = f({a: log(1), b});'],
    }),
    'an object parameter given too few keys': inRun({
        declaration: objectFunction,
        use: ['const r = f({a});'],
    }),
    'an object parameter given the wrong keys': inRun({
        declaration: objectFunction,
        use: ['const r = f({a, c: b});'],
    }),
    'an object parameter given a spread': inRun({
        declaration: objectFunction,
        use: ['const r = f({...list, b});'],
    }),
    'an object parameter given a string key': inRun({
        declaration: objectFunction,
        use: ["const r = f({'a': a, b});"],
    }),
    'a declared body variable hiding a use': inRun({
        declaration: [
            'function f() {',
            '    var total = 1;',
            '    return total;',
            '}',
        ],
        use: ['log(ok && f());'],
    }),
    'a name read between the declaration and the call': inRun({
        declaration: totalFunction,
        use: [
            'log(total);',
            'log(ok && f());',
        ],
    }),
    'a name used as an object key before the call': inRun({
        declaration: totalFunction,
        use: [
            'log({total: 1});',
            'log(ok && f());',
        ],
    }),
    'a name in an array before the call': inRun({
        declaration: totalFunction,
        use: [
            'log([total]);',
            'log(ok && f());',
        ],
    }),
    'a name in a block before the call': inRun({
        declaration: totalFunction,
        use: [
            'if (ok) {',
            '    log(total);',
            '}',
            'log(ok && f());',
        ],
    }),
    'a block that never closes around a name use': inRun({
        declaration: totalFunction,
        use: [
            'if (ok) {',
            '    total;',
            '    log(ok && f());',
        ],
    }).replace(/\n}\n$/, '\n'),
    'a call dedented from its declaration': [
        'export function run(a: number, ok: boolean, log: (value: unknown) => unknown) {',
        '    if (ok) {',
        `        ${reviewNote('f')}`,
        '        function f(a: number) {',
        '            return a;',
        '        }',
        '    log(ok && f(a));',
        '    }',
        '}',
        '',
    ].join('\n'),
    'an arrow function used in an expression': inRun({
        declaration: [
            'const f = (a: number): number => {',
            '    return a;',
            '};',
        ],
        use: ['const r = ok && f(a);'],
    }),
};

const hiddenTotalReason =
    "its call is not the first thing its statement evaluates, or it runs conditionally, in a loop, or in a callback, and it can't be written as an arrow at its use because total, which its body reads, is declared again between its declaration and its use";

/** Each with why the rule says it left the function alone. */
const untouchedScenarios: Record<string, {reason: string; source: string}> = {
    'a generic function': {
        reason: 'it is generic',
        source: inRun({
            declaration: [
                'function f<T>(a: T) {',
                '    return a;',
                '}',
            ],
            use: ['const r = f(a);'],
        }),
    },
    'a generator': {
        reason: 'it is a generator',
        source: inRun({
            declaration: [
                'function* f(a: number) {',
                '    yield a;',
                '}',
            ],
            use: ['const r = f(a);'],
        }),
    },
    'a rest parameter': {
        reason: 'its parameters are not plain names',
        source: inRun({
            declaration: [
                'function f(...rest: number[]) {',
                '    return rest;',
                '}',
            ],
            use: ['const r = f(a);'],
        }),
    },
    'a signature that never closes': {
        reason: 'its parameter list does not close',
        source: `${reviewNote('f')}\nfunction f(a: number {\n`,
    },
    'a body that never closes': {
        reason: 'its body does not close',
        source: `${reviewNote('f')}\nfunction f(a: number) {\n    return a;\n`,
    },
    'a note with nothing after it': {
        reason: 'no function declaration sits right under its note',
        source: `${reviewNote('f')}\n`,
    },
    'a function without parentheses': {
        reason: 'it is not a function',
        source: inRun({
            declaration: [
                'function f {',
                '    return 1;',
                '}',
            ],
            use: ['const r = f(a);'],
        }),
    },
    'an arrow with a typed name': {
        reason: 'it is a typed const',
        source: inRun({
            declaration: [
                'const f: (a: number) => number = (a) => {',
                '    return a;',
                '};',
            ],
            use: ['const r = f(a);'],
        }),
    },
    'an arrow with an expression body': {
        reason: 'its body is not a block',
        source: inRun({
            declaration: ['const f = (a: number) => a + 1;'],
            use: ['const r = f(a);'],
        }),
    },
    'a generic arrow': {
        reason: 'it is generic',
        source: inRun({
            declaration: [
                'const f = <T,>(a: T) => {',
                '    return a;',
                '};',
            ],
            use: ['const r = f(a);'],
        }),
    },
    'a constant that is not a function': {
        reason: 'it is not a function',
        source: inRun({
            declaration: ['const f = 5;'],
            use: ['const r = f;'],
        }),
    },
    'a constant set to a parenthesized value': {
        reason: 'it is not an arrow function',
        source: inRun({
            declaration: ['const f = (a);'],
            use: ['const r = f(a);'],
        }),
    },
    'a call that never closes': {
        reason: 'its call does not close',
        source: atTopLevel({
            use: ['const r = f(a;'],
        }),
    },
    'an overload signature': {
        reason: 'its body is not a block',
        source: inRun({
            declaration: ['function f(a: number): number;'],
            use: ['const r = f(a);'],
        }),
    },
    'an async keyword without a function': {
        reason: 'it is not a function',
        source: inRun({
            declaration: [
                'async x f() {',
                '    return 1;',
                '}',
            ],
            use: ['const r = f(a);'],
        }),
    },
    'a note that renames to a non-name': {
        reason: 'it has no plain name',
        source: [
            '// REVIEW NOTE: f was moved here from its top-level declaration. It was renamed to ( by hand.',
            'function (a) {',
            '    return a;',
            '}',
            'const r = f(a);',
        ].join('\n'),
    },
    'a declaration keyword that is not a function': {
        reason: 'no function declaration sits right under its note',
        source: inRun({
            declaration: ['let f = 1;'],
            use: ['const r = f(a);'],
        }),
    },
    'a name that is not the noted one': {
        reason: 'the declaration under its note is f, not the function the note names',
        source: `${reviewNote('g')}\nfunction f(a: number) {\n    return a;\n}\nconst r = f(a);\n`,
    },
    'a declaration indented differently than its note': {
        reason: 'no function declaration sits right under its note',
        source: `${reviewNote('f')}\n  function f(a: number) {\n    return a;\n  }\nconst r = f(a);\n`,
    },
    'a function with no call': {
        reason: 'it has 0 references in its block, not one',
        source: inRun({
            use: ['log(a);'],
        }),
    },
    'a function with two calls': {
        reason: 'it has 2 references in its block, not one',
        source: inRun({
            use: [
                'const r = f(a);',
                'const s = f(b);',
            ],
        }),
    },
    'a call before the declaration': {
        reason: 'its one reference is not below its declaration',
        source: inRun({
            before: ['const r = f(a);'],
            use: ['log(r);'],
        }),
    },
    'a call sharing the declaration line': {
        reason: 'its use is not in the statement right below it',
        source: inRun({
            declaration: ['function f(a: number) { return a; } const r = f(a);'],
            use: [],
        }),
    },
    'an arrow use after a declaration with a trailing comment': {
        reason: "its call is not the first thing its statement evaluates, or it runs conditionally, in a loop, or in a callback, and it can't be written as an arrow at its use because something follows its declaration on the same line",
        source: inRun({
            declaration: [
                'function f(a: number) {',
                '    return a;',
                '} // trailing',
            ],
            use: ['const r = ok && f(a);'],
        }),
    },
    'a parameter incremented after': {
        reason: 'its body assigns a parameter',
        source: withParameterAssignment('a++'),
    },
    'a parameter incremented before': {
        reason: 'its body assigns a parameter',
        source: withParameterAssignment('++a'),
    },
    'a parameter decremented after': {
        reason: 'its body assigns a parameter',
        source: withParameterAssignment('a--'),
    },
    'a parameter decremented before': {
        reason: 'its body assigns a parameter',
        source: withParameterAssignment('--a'),
    },
    'a parameter assigned': {
        reason: 'its body assigns a parameter',
        source: withParameterAssignment('(a = 2)'),
    },
    'a parameter added to': {
        reason: 'its body assigns a parameter',
        source: withParameterAssignment('(a += 2)'),
    },
    'a parameter shifted': {
        reason: 'its body assigns a parameter',
        source: withParameterAssignment('(a >>= 2)'),
    },
    'a call statement after an unfinished one': {
        reason: 'the code above it does not end its statement, so a leading ( would continue it',
        source: inRun({
            before: ['log(1)'],
            use: ['f(a);'],
        }),
    },
    'a function used as a value': {
        reason: "its one reference is not a call, and it can't be written as an arrow at its use because its one reference is neither a call nor a callback passed by name",
        source: inRun({
            use: ['const r = f;'],
        }),
    },
    'a name declared in the block of the call': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'if (ok) {',
                '    const total = 5;',
                '    log(ok && f());',
                '}',
            ],
        }),
    },
    'a name declared with var before the call': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'var total = 5;',
                'log(ok && f());',
            ],
        }),
    },
    'a name destructured in the block of the call': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'if (ok) {',
                '    const {total} = list;',
                '    log(ok && f());',
                '}',
            ],
        }),
    },
    'a name destructured with var before the call': {
        reason: "its statement declares more than one plain name, and it can't be written as an arrow at its use because total, which its body reads, is declared again between its declaration and its use",
        source: inRun({
            declaration: totalFunction,
            use: [
                'var {total} = list;',
                'log(ok && f());',
            ],
        }),
    },
    'a name that is an arrow parameter around the call': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'list.forEach((total) => {',
                '    log(ok && f());',
                '});',
            ],
        }),
    },
    'a name that is a catch parameter around the call': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'try {',
                '    log(1);',
                '} catch (total) {',
                '    log(ok && f());',
                '}',
            ],
        }),
    },
    'a name that is a function parameter around the call': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'function other(total) {',
                '    log(ok && f());',
                '}',
            ],
        }),
    },
    'a name that is an arrow parameter with an expression body': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: ['list.forEach((total) => log(ok && f()));'],
        }),
    },
    'a name that is a bare arrow parameter around the call': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'list.forEach(total => {',
                '    log(ok && f());',
                '});',
            ],
        }),
    },
    'a name that is a bare arrow parameter with an expression body': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: ['list.forEach(total => log(ok && f()));'],
        }),
    },
    'a name that is a loop variable around the call': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'for (const total of list) {',
                '    log(ok && f());',
                '}',
            ],
        }),
    },
    'a name that is a loop variable without braces': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: ['for (const total of list) log(ok && f());'],
        }),
    },
    'a name that is a class in the block of the call': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'if (ok) {',
                '    class total {}',
                '    log(ok && f());',
                '}',
            ],
        }),
    },
    'a top-level name hiding the body': {
        reason: hiddenTotalReason,
        source: atTopLevel({
            declaration: totalFunction,
            use: [
                'const total = 5;',
                'const r = ok && f();',
            ],
        }),
    },
    'a block that never closes around a declaration': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'const total = 5;',
                'log(ok && f());',
            ],
        }).replace(/\n}\n$/, '\n'),
    },
    'a loop body that never closes': {
        reason: hiddenTotalReason,
        source: inRun({
            declaration: totalFunction,
            use: [
                'for (const total of list) {',
                '    log(ok && f());',
            ],
        }).replace(/\n}\n$/, '\n'),
    },
    'a call dedented past a line of its declaration': {
        reason: "its call is not the first thing its statement evaluates, or it runs conditionally, in a loop, or in a callback, and it can't be written as an arrow at its use because one of its lines is indented too little to shift left to the indentation of its use",
        source: [
            'export function run(a: number, ok: boolean, log: (value: unknown) => unknown) {',
            '    if (ok) {',
            `        ${reviewNote('f')}`,
            '        function f(a: number) {',
            '  return a;',
            '        }',
            '    log(ok && f(a));',
            '    }',
            '}',
            '',
        ].join('\n'),
    },
};

const awaitScenarioOutcomes = {
    sync: {
        'await f(a);': Outcome.Value,
        'f(a);': Outcome.Value,
        'const r = await f(a);': Outcome.Value,
        'const r = f(a);': Outcome.Value,
        'return f(a);': Outcome.Value,
    },
    awaiting: {
        'await f(a);': Outcome.Value,
        'f(a);': Outcome.Value,
        'const r = await f(a);': Outcome.Value,
        'const r = f(a);': Outcome.Arrow,
        'return f(a);': Outcome.Arrow,
    },
    plain: {
        'await f(a);': Outcome.Value,
        'f(a);': Outcome.Value,
        'const r = await f(a);': Outcome.Value,
        'const r = f(a);': Outcome.Arrow,
        'return f(a);': Outcome.Arrow,
    },
};

const awaitDeclarations = {
    sync: syncFunction,
    awaiting: asyncAwaitingFunction,
    plain: asyncPlainFunction,
};

/** Every scenario's outcome, keyed by its name. */
async function findOutcomes(scenarios: Readonly<Record<string, string>>) {
    return typedObjectFromEntries(
        await awaitedBlockingMap(
            getObjectTypedEntries(scenarios),
            async ([
                name,
                source,
            ]) => {
                return [
                    name,
                    await findOutcome(source),
                ] as const;
            },
        ),
    );
}

describe('inlined-functions-as-values scenarios', () => {
    it('writes the function as a value called where it is declared', async () => {
        assert.deepEquals(
            await findOutcomes(valueScenarios),
            mapObjectValues(valueScenarios, () => {
                return {
                    outcome: Outcome.Value,
                    reasons: [],
                };
            }),
        );
    });

    it('writes the function as an arrow at its use', async () => {
        assert.deepEquals(
            await findOutcomes(arrowScenarios),
            mapObjectValues(arrowScenarios, () => {
                return {
                    outcome: Outcome.Arrow,
                    reasons: [],
                };
            }),
        );
    });

    it('leaves the function as the inlined functions rule left it, and says why', async () => {
        assert.deepEquals(
            await findOutcomes(mapObjectValues(untouchedScenarios, (name, {source}) => source)),
            mapObjectValues(untouchedScenarios, (name, {reason}) => {
                return {
                    outcome: Outcome.Untouched,
                    reasons: [`${reason}.`],
                };
            }),
        );
    });

    it('rewrites an async function with an await where its call is used or its body awaits', async () => {
        assert.deepEquals(
            await findOutcomes(
                typedObjectFromEntries(
                    getObjectTypedEntries(awaitScenarioOutcomes).flatMap(
                        ([
                            kind,
                            outcomes,
                        ]) => {
                            return getObjectTypedKeys(outcomes).map((use) => {
                                return [
                                    `${kind}: ${use}`,
                                    inRun({
                                        declaration: awaitDeclarations[kind],
                                        use: [use],
                                    }),
                                ] as const;
                            });
                        },
                    ),
                ),
            ),
            typedObjectFromEntries(
                getObjectTypedEntries(awaitScenarioOutcomes).flatMap(
                    ([
                        kind,
                        outcomes,
                    ]) => {
                        return getObjectTypedEntries(outcomes).map(
                            ([
                                use,
                                outcome,
                            ]) => {
                                return [
                                    `${kind}: ${use}`,
                                    {
                                        outcome,
                                        reasons: [],
                                    },
                                ] as const;
                            },
                        );
                    },
                ),
            ),
        );
    });

    it('leaves an untracked file alone', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/other.ts': 'export {};\n',
            });
            repo.commitAll('base');
            repo.write({
                'src/file.ts': inRun({
                    use: ['const r = f(a);'],
                }),
            });

            await runValueRule(repo);

            assert.deepEquals(repo.log(), ['base']);
        } finally {
            repo.cleanup();
        }
    });
});
