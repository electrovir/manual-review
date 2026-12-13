import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {importOnlyFilesRule} from './import-only-files.js';

function committedWithNote({importLine, body}: Readonly<{importLine: string; body: string}>) {
    return [
        importLine,
        '',
        '// REVIEW NOTE: run was moved from src/old.ts. 2 locations use this function.',
        'export function run() {',
        `    return ${body};`,
        '}',
        '',
    ].join('\n');
}

async function stageImportOnlyFiles({base, changed}: Readonly<{base: string; changed: string}>) {
    const repo = createTestRepo();
    repo.write({
        'src/a.ts': base,
    });
    const reviewBase = repo.commitAll('base');
    repo.write({
        'src/a.ts': changed,
    });
    await importOnlyFilesRule.run({
        git: repo.git,
        reviewBase,
        excludePathspecs: [],
    });
    return {
        staged: repo.stagedFiles(),
        unstagedDiff: repo.git.run([
            'diff',
            '--',
            'src/a.ts',
        ]),
        repo,
    };
}

describe(importOnlyFilesRule.name, () => {
    it('stages a file left with only import changes and a removed review note', async () => {
        const {staged, unstagedDiff, repo} = await stageImportOnlyFiles({
            base: committedWithNote({
                importLine: "import {alpha} from './alpha.js';",
                body: 'alpha',
            }),
            changed: [
                "import {alpha} from './beta.js';",
                '',
                'export function run() {',
                '    return alpha;',
                '}',
                '',
            ].join('\n'),
        });

        try {
            assert.deepEquals(
                {
                    staged,
                    unstagedDiff,
                },
                {
                    staged: [
                        'src/a.ts',
                    ],
                    unstagedDiff: '',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('stages a file whose only remaining change is a removed review note', async () => {
        const base = committedWithNote({
            importLine: "import {alpha} from './alpha.js';",
            body: 'alpha',
        });
        const {staged, repo} = await stageImportOnlyFiles({
            base,
            changed: base.replace(/\/\/ REVIEW NOTE:.*\n/, ''),
        });

        try {
            assert.deepEquals(staged, [
                'src/a.ts',
            ]);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a file whose review note removal comes with a real code change', async () => {
        const {staged, repo} = await stageImportOnlyFiles({
            base: committedWithNote({
                importLine: "import {alpha} from './alpha.js';",
                body: 'alpha',
            }),
            changed: [
                "import {alpha} from './alpha.js';",
                '',
                'export function run() {',
                '    return alpha * 2;',
                '}',
                '',
            ].join('\n'),
        });

        try {
            assert.deepEquals(staged, []);
        } finally {
            repo.cleanup();
        }
    });
});
