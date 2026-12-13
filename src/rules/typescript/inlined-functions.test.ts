import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo, type TestRepo} from '../../git/test-repo.mock.js';
import {inlinedFunctionsRule} from './inlined-functions.js';

const commitMessage = 'Commit inlined functions moved to their call site';

const before = `import {awaitedForEach} from '@augment-vir/common';
import {readStats} from './storage.js';

/**
 * Every book is a candidate, and
 * {@link wasLastEditedByImport} sorts them out.
 */
const batchSize = 100;

/** Whether the import came last. */
async function wasLastEditedByImport({book}: {book: {id: string; editedAt?: number}}) {
    if (!book.editedAt) {
        return true;
    }

    const stats = await readStats(book.id);

    return !!stats && stats.modified > book.editedAt;
}

export async function run(books: {id: string; editedAt?: number}[]) {
    await awaitedForEach(books, async (book) => {
        if (
            await wasLastEditedByImport({
                book,
            })
        ) {
            console.log('reindex', book.id);
        }
    });
}
`;

const after = `import {awaitedForEach} from '@augment-vir/common';
import {readStats} from './storage.js';

/**
 * Every book is a candidate, and the run sorts them out by edit age.
 */
const batchSize = 100;

export async function run(books: {id: string; editedAt?: number}[]) {
    await awaitedForEach(books, async (book) => {
        /** Without a stored edit time the import came last. */
        const stats = book.editedAt ? await readStats(book.id) : undefined;

        if (!book.editedAt || (!!stats && stats.modified > book.editedAt)) {
            console.log('reindex', book.id);
        }
    });
}
`;

const expectedCommitted = `import {awaitedForEach} from '@augment-vir/common';
import {readStats} from './storage.js';

/**
 * Every book is a candidate, and
 * {@link wasLastEditedByImport} sorts them out.
 */
const batchSize = 100;

export async function run(books: {id: string; editedAt?: number}[]) {
    await awaitedForEach(books, async (book) => {
        // REVIEW NOTE: wasLastEditedByImport was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
        /** Whether the import came last. */
        async function wasLastEditedByImport({book}: {book: {id: string; editedAt?: number}}) {
            if (!book.editedAt) {
                return true;
            }

            const stats = await readStats(book.id);

            return !!stats && stats.modified > book.editedAt;
        }
        if (
            await wasLastEditedByImport({
                book,
            })
        ) {
            console.log('reindex', book.id);
        }
    });
}
`;

function readCommitted(repo: TestRepo, path: string) {
    return repo.git.run([
        'show',
        `HEAD:${path}`,
    ]);
}

async function runInlinedFunctions({
    base,
    changed,
}: Readonly<{
    base: Readonly<Record<string, string>>;
    changed: Readonly<Record<string, string>>;
}>) {
    const repo = createTestRepo();
    repo.write(base);
    repo.commitAll('base');
    repo.write(changed);
    const workingTree = repo.snapshotWorkingTree();

    await inlinedFunctionsRule.run({
        git: repo.git,
        reviewBase: repo.git
            .run([
                'rev-parse',
                'HEAD',
            ])
            .trim(),
        excludePathspecs: [],
    });

    return {
        repo,
        workingTree,
    };
}

describe('inlinedFunctionsRule', () => {
    it('moves an inlined function unchanged into the callback just above its one call, ignoring mentions in comments, leaving the inline for review', async () => {
        const {repo, workingTree} = await runInlinedFunctions({
            base: {
                'src/backfill.ts': before,
            },
            changed: {
                'src/backfill.ts': after,
            },
        });

        try {
            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo, 'src/backfill.ts'),
                    workingTree: repo.snapshotWorkingTree(),
                    staged: repo.stagedFiles(),
                },
                {
                    log: [
                        commitMessage,
                        'base',
                    ],
                    committed: expectedCommitted,
                    workingTree,
                    staged: [],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('moves an inlined function with a generic return type whose destructured parameters the enclosing callback also declares', async () => {
        const header =
            'async function wasLastEditedByImport({book}: {book: {id: string; editedAt?: number}})';
        const typedHeader = `${header}: Promise<boolean>`;
        const {repo} = await runInlinedFunctions({
            base: {
                'src/backfill.ts': before.replace(header, typedHeader),
            },
            changed: {
                'src/backfill.ts': after,
            },
        });

        try {
            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo, 'src/backfill.ts'),
                },
                {
                    log: [
                        commitMessage,
                        'base',
                    ],
                    committed: expectedCommitted.replace(header, typedHeader),
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('moves an inlined const arrow function the same way', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/labels.ts': `const describeRange = ({dayFrom, dayTo}: {dayFrom: number; dayTo?: number}) => {
    const start = \`day \${dayFrom}\`;
    const end = dayTo == undefined ? 'onward' : \`to day \${dayTo}\`;
    return [start, end].join(' ');
};

export function label(range: {dayFrom: number; dayTo?: number}, name: string) {
    return \`\${name}: \${describeRange(range)}\`;
}
`,
            },
            changed: {
                'src/labels.ts': `export function label(range: {dayFrom: number; dayTo?: number}, name: string) {
    const start = \`day \${range.dayFrom}\`;
    const end = range.dayTo == undefined ? 'onward' : \`to day \${range.dayTo}\`;
    return \`\${name}: \${[start, end].join(' ')}\`;
}
`,
            },
        });

        try {
            assert.strictEquals(
                readCommitted(repo, 'src/labels.ts'),
                `export function label(range: {dayFrom: number; dayTo?: number}, name: string) {
    // REVIEW NOTE: describeRange was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
    const describeRange = ({dayFrom, dayTo}: {dayFrom: number; dayTo?: number}) => {
        const start = \`day \${dayFrom}\`;
        const end = dayTo == undefined ? 'onward' : \`to day \${dayTo}\`;
        return [start, end].join(' ');
    };
    return \`\${name}: \${describeRange(range)}\`;
}
`,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('puts the function above the whole statement when its call is a property of an object literal', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/report.ts': `function buildStay(entries: string[]) {
    const first = entries[0] ?? 'none';
    const count = entries.length;
    return {first, count};
}

export function buildReport(entries: string[]) {
    const report = {
        name: 'stay',
        stay: buildStay(entries),
    };
    return report;
}
`,
            },
            changed: {
                'src/report.ts': `export function buildReport(entries: string[]) {
    const report = {
        name: 'stay',
        stay: {
            first: entries[0] ?? 'none',
            count: entries.length,
        },
    };
    return report;
}
`,
            },
        });

        try {
            assert.strictEquals(
                readCommitted(repo, 'src/report.ts'),
                `export function buildReport(entries: string[]) {
    // REVIEW NOTE: buildStay was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
    function buildStay(entries: string[]) {
        const first = entries[0] ?? 'none';
        const count = entries.length;
        return {first, count};
    }
    const report = {
        name: 'stay',
        stay: buildStay(entries),
    };
    return report;
}
`,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a deleted function alone when the code that replaced its call does not carry its body', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/checks.ts': `import {readStats} from './storage.js';

async function hasFreshReport(id: string, since: number) {
    const stats = await readStats(id);
    const reportAge = Date.now() - stats.modified;
    return reportAge < since;
}

export async function run(id: string) {
    if (await hasFreshReport(id, 1000)) {
        console.log('fresh', id);
    }
}
`,
            },
            changed: {
                'src/checks.ts': `import {readStats} from './storage.js';

export async function run(id: string) {
    if (id.startsWith('legacy-')) {
        console.log('fresh', id);
    }
}
`,
            },
        });

        try {
            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a function alone when its name is still used or it is exported', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/still-used.ts':
                    'function helper(value: number) {\n    return value + 1;\n}\n\nexport function run(value: number) {\n    return helper(value) + helper(2);\n}\n',
                'src/exported.ts':
                    'export function helper(value: number) {\n    return value + 1;\n}\n\nexport function run(value: number) {\n    return helper(value);\n}\n',
            },
            changed: {
                'src/still-used.ts':
                    'function helper(value: number) {\n    return value + 1;\n}\n\nexport function run(value: number) {\n    return value + 1 + helper(2);\n}\n',
                'src/exported.ts':
                    'export function run(value: number) {\n    return value + 1;\n}\n',
            },
        });

        try {
            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('moves a function even when the call site redeclares a name it reads', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/shadowed.ts': `const limit = 5;

function capped(value: number) {
    const doubled = value * 2;
    return Math.min(doubled, limit);
}

export function run(values: number[]) {
    const limit = 10;
    return values.map((value) => {
        return capped(value) + limit;
    });
}
`,
            },
            changed: {
                'src/shadowed.ts': `const limit = 5;

export function run(values: number[]) {
    const limit = 10;
    return values.map((value) => {
        const doubled = value * 2;
        return Math.min(doubled, 5) + limit;
    });
}
`,
            },
        });

        try {
            assert.deepEquals(
                {
                    log: repo.log(),
                    committed: readCommitted(repo, 'src/shadowed.ts'),
                },
                {
                    log: [
                        commitMessage,
                        'base',
                    ],
                    committed: `const limit = 5;

export function run(values: number[]) {
    const limit = 10;
    return values.map((value) => {
        // REVIEW NOTE: capped was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
        function capped(value: number) {
            const doubled = value * 2;
            return Math.min(doubled, limit);
        }
        return capped(value) + limit;
    });
}
`,
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('moves a function into the catch block that calls it, where the enclosing function also declares its parameters', async () => {
        const params =
            '{catalogClient, loanRecord, shelfItemId}: Readonly<{catalogClient: CatalogClient; loanRecord: LoanRecord; shelfItemId: string}>';
        const enclosingParams =
            '{catalogClient, loanRecord, bookCopy}: Readonly<{catalogClient: CatalogClient; loanRecord: LoanRecord; bookCopy: BookCopy}>';
        const {repo} = await runInlinedFunctions({
            base: {
                'src/refresh.ts': `import {handleError} from './errors.js';

async function recordSyncFailure(${params}): Promise<void> {
    try {
        await catalogClient.prisma.shelfItem.update({
            where: {id: shelfItemId},
            data: {syncFailedAt: new Date()},
        });
    } catch (error) {
        handleError(error, {loanRecordId: loanRecord.id});
    }
}

export async function refreshBook(${enclosingParams}): Promise<void> {
    try {
        await runSync(bookCopy);
    } catch (error) {
        handleError(error);
        await recordSyncFailure({catalogClient, loanRecord, shelfItemId: bookCopy.id});
    }
}
`,
            },
            changed: {
                'src/refresh.ts': `import {handleError} from './errors.js';

export async function refreshBook(${enclosingParams}): Promise<void> {
    try {
        await runSync(bookCopy);
    } catch (error) {
        handleError(error);
        try {
            await catalogClient.prisma.shelfItem.update({
                where: {id: bookCopy.id},
                data: {syncFailedAt: new Date()},
            });
        } catch (recordError) {
            handleError(recordError, {loanRecordId: loanRecord.id});
        }
    }
}
`,
            },
        });

        try {
            assert.strictEquals(
                readCommitted(repo, 'src/refresh.ts'),
                `import {handleError} from './errors.js';

export async function refreshBook(${enclosingParams}): Promise<void> {
    try {
        await runSync(bookCopy);
    } catch (error) {
        handleError(error);
        // REVIEW NOTE: recordSyncFailure was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
        async function recordSyncFailure(${params}): Promise<void> {
            try {
                await catalogClient.prisma.shelfItem.update({
                    where: {id: shelfItemId},
                    data: {syncFailedAt: new Date()},
                });
            } catch (error) {
                handleError(error, {loanRecordId: loanRecord.id});
            }
        }
        await recordSyncFailure({catalogClient, loanRecord, shelfItemId: bookCopy.id});
    }
}
`,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('renames the moved function when the inlined code declares its name', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/backfill.ts': `async function isImported({book}: {book: Book}): Promise<boolean> {
    const stats = await readStats(book.id);
    return !book.editedAt || (!!stats && stats.modified > book.editedAt);
}

export async function run(books: Book[]) {
    await awaitedForEach(books, async (book) => {
        if (await isImported({book})) {
            console.log('reindex', book.id);
        }
    });
}
`,
            },
            changed: {
                'src/backfill.ts': `export async function run(books: Book[]) {
    await awaitedForEach(books, async (book) => {
        const stats = await readStats(book.id);
        const isImported = !book.editedAt || (!!stats && stats.modified > book.editedAt);
        if (isImported) {
            console.log('reindex', book.id);
        }
    });
}
`,
            },
        });

        try {
            assert.strictEquals(
                readCommitted(repo, 'src/backfill.ts'),
                `export async function run(books: Book[]) {
    await awaitedForEach(books, async (book) => {
        // REVIEW NOTE: isImported was moved here from its top-level declaration. It is renamed to isImported2 because the inlined code declares isImported. The rest of the diff inlines it into its one call below.
        async function isImported2({book}: {book: Book}): Promise<boolean> {
            const stats = await readStats(book.id);
            return !book.editedAt || (!!stats && stats.modified > book.editedAt);
        }
        if (await isImported2({book})) {
            console.log('reindex', book.id);
        }
    });
}
`,
            );
        } finally {
            repo.cleanup();
        }
    });

    const importBase = `async function isImported({book}: {book: Book}): Promise<boolean> {
    const stats = await readStats(book.id);
    return !book.editedAt || (!!stats && stats.modified > book.editedAt);
}

export async function run(books: Book[]) {
    await awaitedForEach(books, async (book) => {
        if (await isImported({book})) {
            console.log('reindex', book.id);
        }
    });
}
`;
    const importChanged = `export async function run(books: Book[]) {
    await awaitedForEach(books, async (book) => {
        const stats = await readStats(book.id);
        const isImported = !book.editedAt || (!!stats && stats.modified > book.editedAt);
        if (isImported) {
            console.log('reindex', book.id);
        }
    });
}
`;

    it('keeps both functions when two inlined functions were called in one statement', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/range.ts': `function isOver(count: number) {
    const limit = readLimit();
    return count > limit.maximum;
}

function isUnder(count: number) {
    const floor = readFloor();
    return count < floor.minimum;
}

export function check(counts: number[]) {
    counts.forEach((count) => {
        if (isOver(count) || isUnder(count)) {
            console.log('out of range', count);
        }
    });
}
`,
            },
            changed: {
                'src/range.ts': `export function check(counts: number[]) {
    counts.forEach((count) => {
        const limit = readLimit();
        const floor = readFloor();
        if (count > limit.maximum || count < floor.minimum) {
            console.log('out of range', count);
        }
    });
}
`,
            },
        });

        try {
            assert.strictEquals(
                readCommitted(repo, 'src/range.ts'),
                `export function check(counts: number[]) {
    counts.forEach((count) => {
        // REVIEW NOTE: isOver was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
        function isOver(count: number) {
            const limit = readLimit();
            return count > limit.maximum;
        }
        // REVIEW NOTE: isUnder was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
        function isUnder(count: number) {
            const floor = readFloor();
            return count < floor.minimum;
        }
        if (isOver(count) || isUnder(count)) {
            console.log('out of range', count);
        }
    });
}
`,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a function alone when its one call opens on a line that closes a block', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/else-if.ts': `function isOver(count: number) {
    const limit = readLimit();
    return count > limit.maximum;
}

export function check(count: number) {
    if (count < 0) {
        console.log('negative', count);
    } else if (isOver(count)) {
        console.log('over', count);
    }
}
`,
            },
            changed: {
                'src/else-if.ts': `export function check(count: number) {
    const limit = readLimit();
    if (count < 0) {
        console.log('negative', count);
    } else if (count > limit.maximum) {
        console.log('over', count);
    }
}
`,
            },
        });

        try {
            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a function alone when another file also uses its name', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/backfill.ts': importBase,
                'src/other.ts': 'export const isImported = false;\n',
            },
            changed: {
                'src/backfill.ts': importChanged,
            },
        });

        try {
            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('skips past numbered names that are already taken when renaming', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/backfill.ts': importBase,
                'src/other.ts': 'export const isImported2 = false;\n',
            },
            changed: {
                'src/backfill.ts': importChanged,
            },
        });

        try {
            assert.matches(
                readCommitted(repo, 'src/backfill.ts'),
                /async function isImported3\(\{book\}: \{book: Book\}\)/,
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a function alone when its one call is outside every other declaration', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/top-level.ts':
                    'function double(value: number) {\n    const twice = value * 2;\n    const label = String(twice);\n    return label;\n}\n\nconsole.log(double(2));\n',
            },
            changed: {
                'src/top-level.ts':
                    'const twice = 2 * 2;\nconst label = String(twice);\nconsole.log(label);\n',
            },
        });

        try {
            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('moves a function that has no blank line after it, and skips untracked files', async () => {
        const {repo} = await runInlinedFunctions({
            base: {
                'src/tight.ts': `function capped(value: number) {
    const doubled = value * 2;
    return Math.min(doubled, 5);
}
export function run(values: number[]) {
    return values.map((value) => {
        return capped(value);
    });
}
`,
            },
            changed: {
                'src/tight.ts': `export function run(values: number[]) {
    return values.map((value) => {
        const doubled = value * 2;
        return Math.min(doubled, 5);
    });
}
`,
                'src/untracked.ts': 'export const untracked = 1;\n',
            },
        });

        try {
            assert.strictEquals(
                readCommitted(repo, 'src/tight.ts'),
                `export function run(values: number[]) {
    return values.map((value) => {
        // REVIEW NOTE: capped was moved here from its top-level declaration. The rest of the diff inlines it into its one call below.
        function capped(value: number) {
            const doubled = value * 2;
            return Math.min(doubled, 5);
        }
        return capped(value);
    });
}
`,
            );
        } finally {
            repo.cleanup();
        }
    });
});
