import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {isChangedLine} from '../factories/staged-diff.mock.js';
import {commentOnlyFilesRule} from './comment-only-files.js';

async function stageCommentOnlyFiles({
    base,
    changed,
}: Readonly<{base: Record<string, string>; changed: Record<string, string>}>) {
    const repo = createTestRepo();
    repo.write(base);
    const reviewBase = repo.commitAll('base');
    repo.write(changed);
    await commentOnlyFilesRule.run({
        git: repo.git,
        reviewBase,
        excludePathspecs: [],
    });
    return repo;
}

function readDiff({
    repo,
    isStaged,
}: Readonly<{repo: ReturnType<typeof createTestRepo>; isStaged: boolean}>) {
    return repo.git.run([
        'diff',
        ...(isStaged ? ['--cached'] : []),
        '--',
        'src/client.ts',
    ]);
}

function readChangedLines(diff: string) {
    return diff
        .split('\n')
        .filter((line) => isChangedLine(line) || /^[-+]$/.test(line) || /^[-+] \*$/.test(line));
}

const proseBefore = `/**
 * Reads the report of the newest check. A policy with no check reads the stored report.
 * Returns \`undefined\` while that check is still running.
 */
export function read(id: string) {
    return lookup(id);
}

/**
 * Loads the policy.
 * Throws when the policy is missing.
 */
export function load(id: string) {
    return find(id);
}

/** Old wording. */
export const limit = 1;
`;

const proseAfter = `/**
 * Reads the report of the newest check. A policy with no check reads the stored report.
 *
 * @returns \`undefined\` while that check is still running.
 */
export function read(id: string) {
    return lookup(id, {fresh: true});
}

/**
 * Loads the policy.
 *
 * @throws when the policy is missing.
 */
export function load(id: string) {
    return find(id);
}

/** New wording. */
export const limit = 2;
`;

describe(commentOnlyFilesRule.name, () => {
    it('stages a file whose only change re-wraps and re-words comments, and refuses any code change', async () => {
        const repo = await stageCommentOnlyFiles({
            base: {
                'src/rewrapped.ts':
                    "/**\n * The suggested address. Always on a receiving\n * domain, the one CS uses.\n */\nexport const value = 'a // b';\n// old note\n",
                'src/mixed.ts': '/** Old doc. */\nexport const value = 1;\n',
                'src/url.ts': "export const url = 'https://a.example.com';\n",
                'src/continuation.ts': 'export const total = 1\n    * 2;\n',
                'src/directive.ts': 'export const total = 1 as string;\n',
            },
            changed: {
                'src/rewrapped.ts':
                    "/**\n * The suggested address. Always on a receiving domain,\n * the one CS uses for every account.\n */\nexport const value = 'a // b';\n",
                'src/mixed.ts': '/** New doc. */\nexport const value = 2;\n',
                'src/url.ts': "export const url = 'https://b.example.com';\n",
                'src/continuation.ts': 'export const total = 1\n    * 3;\n',
                'src/directive.ts': '// @ts-nocheck\nexport const total = 1 as string;\n',
            },
        });

        try {
            assert.deepEquals(
                {
                    staged: repo.stagedFiles(),
                    unstagedDiff: repo.git.run([
                        'diff',
                        '--',
                        'src/rewrapped.ts',
                    ]),
                },
                {
                    staged: [
                        'src/rewrapped.ts',
                    ],
                    unstagedDiff: '',
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('stages a prose Returns or Throws line turned into its tag beside code changes, and nothing else', async () => {
        const repo = await stageCommentOnlyFiles({
            base: {
                'src/client.ts': proseBefore,
            },
            changed: {
                'src/client.ts': proseAfter,
            },
        });

        try {
            const remaining = readDiff({
                repo,
                isStaged: false,
            });
            assert.deepEquals(
                {
                    staged: readChangedLines(
                        readDiff({
                            repo,
                            isStaged: true,
                        }),
                    ),
                    remaining: readChangedLines(remaining),
                },
                {
                    staged: [
                        '- * Returns `undefined` while that check is still running.',
                        '+ *',
                        '+ * @returns `undefined` while that check is still running.',
                        '- * Throws when the policy is missing.',
                        '+ *',
                        '+ * @throws when the policy is missing.',
                    ],
                    remaining: [
                        '-    return lookup(id);',
                        '+    return lookup(id, {fresh: true});',
                        '-/** Old wording. */',
                        '-export const limit = 1;',
                        '+/** New wording. */',
                        '+export const limit = 2;',
                    ],
                },
            );
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a tag change alone when its words also changed', async () => {
        const repo = await stageCommentOnlyFiles({
            base: {
                'src/client.ts':
                    '/**\n * Reads the report.\n * Returns the report.\n */\nexport function read(id: string) {\n    return lookup(id);\n}\n',
            },
            changed: {
                'src/client.ts':
                    '/**\n * Reads the report.\n *\n * @returns the newest report, or nothing while it runs.\n */\nexport function read(id: string) {\n    return lookup(id, {fresh: true});\n}\n',
            },
        });

        try {
            assert.deepEquals(repo.stagedFiles(), []);
        } finally {
            repo.cleanup();
        }
    });

    it('leaves a code continuation line that starts with Returns alone', async () => {
        const repo = await stageCommentOnlyFiles({
            base: {
                'src/client.ts':
                    'export const first = 1;\n\n\n\n\n\nexport const total = base\n    * Returns 2;\n',
            },
            changed: {
                'src/client.ts':
                    'export const first = 2;\n\n\n\n\n\nexport const total = base\n    * @returns 2;\n',
            },
        });

        try {
            assert.deepEquals(repo.stagedFiles(), []);
        } finally {
            repo.cleanup();
        }
    });
});
