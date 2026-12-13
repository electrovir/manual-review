import {assert} from '@augment-vir/assert';
import {describe, it, itCases} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {readStagedDiff} from '../factories/staged-diff.mock.js';
import {spreadsMovedIntoAndRule} from './spreads-moved-into-and.js';

async function stageSpreads({before, after}: Readonly<{before: string; after: string}>) {
    const repo = createTestRepo();
    try {
        repo.write({
            'src/file.ts': before,
        });
        const reviewBase = repo.commitAll('base');
        repo.write({
            'src/file.ts': after,
        });
        await spreadsMovedIntoAndRule.run({
            git: repo.git,
            reviewBase,
            excludePathspecs: [],
        });
        return {
            ...readStagedDiff(repo),
            stagedContents: repo.git.run([
                'show',
                ':src/file.ts',
            ]),
        };
    } finally {
        repo.cleanup();
    }
}

const queryBefore = `export async function findCheck(checkId: string) {
    return await prisma.check.findFirst({
        where: {
            ...currentCheckWhere,
            id: checkId,
        },
        take: 1,
    });
}
`;

const wrappedAnd = '            AND: [\n                currentCheckWhere,\n            ],\n';

const andBefore = `export const where = {
    ...currentWhere,
    AND: [{deleted: false}],
    id,
};
`;

describe(spreadsMovedIntoAndRule.name, () => {
    itCases(
        async (params: Parameters<typeof stageSpreads>[0]) => {
            const {staged, unstaged} = await stageSpreads(params);
            return {
                staged,
                unstaged,
            };
        },
        [
            {
                it: 'stages a spread that became a wrapped AND entry, leaving the real change',
                input: {
                    before: queryBefore,
                    after: queryBefore
                        .replace('            ...currentCheckWhere,\n', wrappedAnd)
                        .replace('take: 1,', 'take: 2,'),
                },
                expect: {
                    staged: [
                        '-            ...currentCheckWhere,',
                        '+            AND: [',
                        '+                currentCheckWhere,',
                        '+            ],',
                    ],
                    unstaged: [
                        '-        take: 1,',
                        '+        take: 2,',
                    ],
                },
            },
            {
                it: 'stages a spread that became an AND entry on one line',
                input: {
                    before: 'export const activeWhere = {...otherWhere, deletedAt: null};\n\nexport const limit = 1;\n',
                    after: 'export const activeWhere = {AND: [otherWhere], deletedAt: null};\n\nexport const limit = 2;\n',
                },
                expect: {
                    staged: [
                        '-export const activeWhere = {...otherWhere, deletedAt: null};',
                        '+export const activeWhere = {AND: [otherWhere], deletedAt: null};',
                    ],
                    unstaged: [
                        '-export const limit = 1;',
                        '+export const limit = 2;',
                    ],
                },
            },
            {
                it: 'leaves the swap alone when the object already had an AND key',
                input: {
                    before: andBefore,
                    after: andBefore.replace(
                        '    ...currentWhere,\n',
                        '    AND: [\n        currentWhere,\n    ],\n',
                    ),
                },
                expect: {
                    staged: [],
                    unstaged: [
                        '-    ...currentWhere,',
                        '+    AND: [',
                        '+        currentWhere,',
                        '+    ],',
                    ],
                },
            },
            {
                it: 'leaves the swap alone when the AND entry names a different identifier',
                input: {
                    before: queryBefore,
                    after: queryBefore.replace(
                        '            ...currentCheckWhere,\n',
                        wrappedAnd.replace('currentCheckWhere', 'archivedCheckWhere'),
                    ),
                },
                expect: {
                    staged: [],
                    unstaged: [
                        '-            ...currentCheckWhere,',
                        '+            AND: [',
                        '+                archivedCheckWhere,',
                        '+            ],',
                    ],
                },
            },
            {
                it: 'leaves a spread inside an array alone',
                input: {
                    before: 'export const filters = [\n    ...baseFilters,\n    extra,\n];\n',
                    after: 'export const filters = [\n    AND: [\n        baseFilters,\n    ],\n    extra,\n];\n',
                },
                expect: {
                    staged: [],
                    unstaged: [
                        '-    ...baseFilters,',
                        '+    AND: [',
                        '+        baseFilters,',
                        '+    ],',
                    ],
                },
            },
        ],
    );

    itCases(
        async (params: Parameters<typeof stageSpreads>[0]) => (await stageSpreads(params)).staged,
        [
            {
                it: 'ignores comments, strings, and regexes before the spread',
                input: {
                    before: "// where {\nexport const pattern = /a{/;\nexport const label = 'x';\nexport const where = {\n    ...currentWhere,\n    id,\n};\n",
                    after: "// where {\nexport const pattern = /a{/;\nexport const label = 'x';\nexport const where = {\n    AND: [currentWhere],\n    id,\n};\n",
                },
                expect: [
                    '-    ...currentWhere,',
                    '+    AND: [currentWhere],',
                ],
            },
            {
                it: 'looks past nested brackets when checking for an existing AND key',
                input: {
                    before: 'export const where = {\n    ...currentWhere,\n    nested: {inner: [1]},\n    id,\n};\n',
                    after: 'export const where = {\n    AND: [currentWhere],\n    nested: {inner: [1]},\n    id,\n};\n',
                },
                expect: [
                    '-    ...currentWhere,',
                    '+    AND: [currentWhere],',
                ],
            },
            {
                it: 'skips over bracket pairs that close before the spread in its object',
                input: {
                    before: 'export const where = {\n    nested: {a: [1]},\n    ...currentWhere,\n    id,\n};\n',
                    after: 'export const where = {\n    nested: {a: [1]},\n    AND: [currentWhere],\n    id,\n};\n',
                },
                expect: [
                    '-    ...currentWhere,',
                    '+    AND: [currentWhere],',
                ],
            },
            {
                it: 'leaves a line that spreads the identifier twice alone',
                input: {
                    before: 'export const where = {...currentWhere, ...currentWhere};\n',
                    after: 'export const where = {AND: [currentWhere], ...currentWhere};\n',
                },
                expect: [],
            },
            {
                it: 'leaves a hunk that only adds lines alone',
                input: {
                    before: 'export const where = {\n    id,\n};\n',
                    after: 'export const where = {\n    id,\n    extra,\n};\n',
                },
                expect: [],
            },
        ],
    );

    it('skips a brand-new file', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/other.ts': 'export const other = 1;\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/new.ts': 'export const where = {AND: [currentWhere]};\n',
            });
            await spreadsMovedIntoAndRule.run({
                git: repo.git,
                reviewBase,
                excludePathspecs: [],
            });
            assert.deepEquals(repo.stagedFiles(), []);
        } finally {
            repo.cleanup();
        }
    });

    itCases(stageSpreads, [
        {
            it: 'stages only the swap when a neighboring hand-merge changes in the same hunk',
            input: {
                before: `export const where = {
    ...currentWhere,
    longRunningTask: {...currentWhere.longRunningTask, ...stateFilter},
    id,
};
`,
                after: `export const where = {
    AND: [
        currentWhere,
    ],
    longRunningTask: stateFilter,
    id,
};
`,
            },
            expect: {
                staged: [
                    '-    ...currentWhere,',
                    '+    AND: [',
                    '+        currentWhere,',
                    '+    ],',
                ],
                unstaged: [
                    '-    longRunningTask: {...currentWhere.longRunningTask, ...stateFilter},',
                    '+    longRunningTask: stateFilter,',
                ],
                stagedContents: `export const where = {
    AND: [
        currentWhere,
    ],
    longRunningTask: {...currentWhere.longRunningTask, ...stateFilter},
    id,
};
`,
            },
        },
    ]);
});
