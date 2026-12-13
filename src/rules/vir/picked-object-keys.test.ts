import {assert} from '@augment-vir/assert';
import {omitObjectKeys} from '@augment-vir/common';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {pickedObjectKeysRule} from './picked-object-keys.js';

const before = `export function readTimes(game: Game) {
    const label = game.name;

    return {
        matchStartedAt: game.matchStartedAt,
        matchPausedAt: game.matchPausedAt,
        matchEndedAt: game.matchEndedAt,
    };
}
`;

async function runRule(after: string, original = before) {
    const repo = createTestRepo();
    try {
        repo.write({
            'src/times.ts': original,
        });
        const reviewBase = repo.commitAll('base');
        repo.write({
            'src/times.ts': after,
        });
        const workingTree = repo.snapshotWorkingTree();
        await pickedObjectKeysRule.run({
            git: repo.git,
            reviewBase,
            excludePathspecs: [],
        });
        return {
            log: repo.log(),
            committed: repo.git.run([
                'show',
                'HEAD:src/times.ts',
            ]),
            workingTree,
            workingTreeAfter: repo.snapshotWorkingTree(),
            stagedFiles: repo.stagedFiles(),
            stashCount: repo.stashCount(),
        };
    } finally {
        repo.cleanup();
    }
}

describe('pickedObjectKeysRule', () => {
    it('commits an object literal turned into pickObjectKeys over the same keys, with a review note', async () => {
        const result = await runRule(`export function readTimes(game: Game) {
    const label = game.title;

    return pickObjectKeys(game, [
        'matchEndedAt',
        'matchStartedAt',
        'matchPausedAt',
    ]);
}
`);

        assert.deepEquals(result.workingTreeAfter, result.workingTree);
        assert.deepEquals(
            omitObjectKeys(result, [
                'workingTree',
                'workingTreeAfter',
            ]),
            {
                log: [
                    'Commit object literals turned into pickObjectKeys or selectFrom',
                    'base',
                ],
                committed: `export function readTimes(game: Game) {
    const label = game.name;

    // REVIEW NOTE: Changed this line to use pickObjectKeys.
    return pickObjectKeys(game, [
        'matchEndedAt',
        'matchStartedAt',
        'matchPausedAt',
    ]);
}
`,
                stagedFiles: [],
                stashCount: 0,
            },
        );
    });

    it('commits an object literal turned into selectFrom over the same keys', async () => {
        const result = await runRule(`export function readTimes(game: Game) {
    const label = game.name;

    return selectFrom(game, {
        matchStartedAt: true,
        matchPausedAt: true,
        matchEndedAt: true,
    });
}
`);

        assert.deepEquals(result.log, [
            'Commit object literals turned into pickObjectKeys or selectFrom',
            'base',
        ]);
        assert.isTrue(
            result.committed.includes('// REVIEW NOTE: Changed this line to use selectFrom.'),
        );
    });

    it('leaves the change for review when the picked keys differ from the copied fields', async () => {
        const result = await runRule(`export function readTimes(game: Game) {
    const label = game.name;

    return selectFrom(game, {
        matchStartedAt: true,
        matchPausedAt: true,
    });
}
`);

        assert.deepEquals(result.log, [
            'base',
        ]);
    });

    it('leaves the change for review when a copied field takes a different source', async () => {
        const result = await runRule(
            `export function readTimes(game: Game) {
    const label = game.name;

    return pickObjectKeys(game, ['matchStartedAt', 'matchPausedAt', 'matchEndedAt']);
}
`,
            before.replace('game.matchEndedAt', 'other.matchEndedAt'),
        );

        assert.deepEquals(result.log, [
            'base',
        ]);
    });

    it('leaves the change for review when a picked key is not a string literal', async () => {
        const result = await runRule(`export function readTimes(game: Game) {
    const label = game.name;

    return pickObjectKeys(game, [startedKey, 'matchPausedAt', 'matchEndedAt']);
}
`);

        assert.deepEquals(result.log, [
            'base',
        ]);
    });

    it('skips a brand-new file', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/other.ts': 'export const other = 1;\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/new.ts': "export const picked = pickObjectKeys(game, ['a']);\n",
            });
            await pickedObjectKeysRule.run({
                git: repo.git,
                reviewBase,
                excludePathspecs: [],
            });
            assert.deepEquals(repo.log(), [
                'base',
            ]);
        } finally {
            repo.cleanup();
        }
    });
});
