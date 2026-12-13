import {assert} from '@augment-vir/assert';
import {describe, it, itCases} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {CodeNodeKind, createIgnoredCodeRule} from './create-ignored-code-rule.js';
import {readStagedDiff} from './staged-diff.mock.js';

async function stageChange({
    chains,
    before,
    after,
}: Readonly<{
    chains: Parameters<typeof createIgnoredCodeRule>[0]['chains'];
    before: string;
    after: string;
}>) {
    const repo = createTestRepo();
    try {
        repo.write({
            'src/file.ts': before,
        });
        const reviewBase = repo.commitAll('base');
        repo.write({
            'src/file.ts': after,
        });
        await createIgnoredCodeRule({
            name: 'test-set/ignored',
            commitMessage: 'Commit ignored code',
            chains,
        }).run({
            git: repo.git,
            reviewBase,
            excludePathspecs: [],
        });
        return readStagedDiff(repo);
    } finally {
        repo.cleanup();
    }
}

const trackCall = [
    [
        {
            name: 'track',
            kind: CodeNodeKind.Call,
        },
    ],
];

describe(createIgnoredCodeRule.name, () => {
    itCases(stageChange, [
        {
            it: 'stages a call added as a whole statement',
            input: {
                chains: trackCall,
                before: 'export function run() {\n    return 1;\n}\n',
                after: "export function run() {\n    analytics.track('run');\n    return 1;\n}\n",
            },
            expect: {
                staged: [
                    "+    analytics.track('run');",
                ],
                unstaged: [],
            },
        },
        {
            it: 'stages a call added inside a template interpolation on an existing line',
            input: {
                chains: trackCall,
                before: 'export const view = html`<div class="row">hi</div>`;\n',
                after: 'export const view = html`<div class="row" ${track(id)}>hi</div>`;\n',
            },
            expect: {
                staged: [
                    '-export const view = html`<div class="row">hi</div>`;',
                    '+export const view = html`<div class="row" ${track(id)}>hi</div>`;',
                ],
                unstaged: [],
            },
        },
        {
            it: 'stages a curried call with its arguments',
            input: {
                chains: [
                    [
                        {
                            name: 'track',
                            kind: CodeNodeKind.Call,
                        },
                    ],
                ],
                before: 'export const value = 1;\n',
                after: "export const value = 1;\ntrack<string>()({\n    key: 'a',\n});\n",
            },
            expect: {
                staged: [
                    '+track<string>()({',
                    "+    key: 'a',",
                    '+});',
                ],
                unstaged: [],
            },
        },
        {
            it: 'stages a property added to an object and leaves a real change beside it',
            input: {
                chains: [
                    [
                        {
                            name: 'meta',
                            kind: CodeNodeKind.Property,
                        },
                    ],
                ],
                before: "export const config = {\n    size: 1,\n    color: 'a',\n};\n",
                after: "export const config = {\n    meta: ['a', 'b'],\n    size: 1,\n    color: 'b',\n};\n",
            },
            expect: {
                staged: [
                    "+    meta: ['a', 'b'],",
                ],
                unstaged: [
                    "-    color: 'a',",
                    "+    color: 'b',",
                ],
            },
        },
        {
            it: 'stages a destructured parameter added to a one-line list',
            input: {
                chains: [
                    [
                        {
                            name: 'extra',
                            kind: CodeNodeKind.Parameter,
                        },
                    ],
                ],
                before: 'export function run({first, second}: Inputs) {}\n',
                after: 'export function run({first, second, extra}: Inputs) {}\n',
            },
            expect: {
                staged: [
                    '-export function run({first, second}: Inputs) {}',
                    '+export function run({first, second, extra}: Inputs) {}',
                ],
                unstaged: [],
            },
        },
        {
            it: 'stages a renamed destructured parameter by its property name',
            input: {
                chains: [
                    [
                        {
                            name: 'extra',
                            kind: CodeNodeKind.Parameter,
                        },
                    ],
                ],
                before: 'export function run({first}: Inputs) {}\n',
                after: 'export function run({first, extra: renamed}: Inputs) {}\n',
            },
            expect: {
                staged: [
                    '-export function run({first}: Inputs) {}',
                    '+export function run({first, extra: renamed}: Inputs) {}',
                ],
                unstaged: [],
            },
        },
        {
            it: 'stages a parameter nested inside a destructured parameter',
            input: {
                chains: [
                    [
                        {
                            name: 'extra',
                            kind: CodeNodeKind.Parameter,
                        },
                    ],
                ],
                before: 'export function run({first, nested: {other}}: Inputs) {}\n',
                after: 'export function run({first, nested: {other, extra}}: Inputs) {}\n',
            },
            expect: {
                staged: [
                    '-export function run({first, nested: {other}}: Inputs) {}',
                    '+export function run({first, nested: {other, extra}}: Inputs) {}',
                ],
                unstaged: [],
            },
        },
        {
            it: 'leaves a destructuring outside a parameter list alone',
            input: {
                chains: [
                    [
                        {
                            name: 'extra',
                            kind: CodeNodeKind.Parameter,
                        },
                    ],
                ],
                before: 'export const {first} = source;\n',
                after: 'export const {first, extra} = source;\n',
            },
            expect: {
                staged: [],
                unstaged: [
                    '-export const {first} = source;',
                    '+export const {first, extra} = source;',
                ],
            },
        },
        {
            it: 'leaves a call with no nameable callee alone',
            input: {
                chains: trackCall,
                before: 'export const value = 1;\n',
                after: 'export const value = 1;\nhandlers[0]();\n',
            },
            expect: {
                staged: [],
                unstaged: [
                    '+handlers[0]();',
                ],
            },
        },
        {
            it: 'leaves a computed property key alone',
            input: {
                chains: [
                    [
                        {
                            name: 'meta',
                            kind: CodeNodeKind.Property,
                        },
                    ],
                ],
                before: 'export const config = {\n    size: 1,\n};\n',
                after: 'export const config = {\n    [meta]: 2,\n    size: 1,\n};\n',
            },
            expect: {
                staged: [],
                unstaged: [
                    '+    [meta]: 2,',
                ],
            },
        },
        {
            it: 'stages a lone import specifier as a whole import',
            input: {
                chains: [
                    [
                        {
                            name: 'track',
                            kind: CodeNodeKind.Import,
                        },
                    ],
                ],
                before: 'export const value = 1;\n',
                after: "import {track} from 'analytics';\nexport const value = 1;\n",
            },
            expect: {
                staged: [
                    "+import {track} from 'analytics';",
                ],
                unstaged: [],
            },
        },
        {
            it: 'stages a specifier added to a multi-line import',
            input: {
                chains: [
                    [
                        {
                            name: 'track',
                            kind: CodeNodeKind.Import,
                        },
                    ],
                ],
                before: "import {\n    one,\n    two,\n} from 'lib';\n",
                after: "import {\n    one,\n    two,\n    type track,\n} from 'lib';\n",
            },
            expect: {
                staged: [
                    '+    type track,',
                ],
                unstaged: [],
            },
        },
        {
            it: 'leaves a match alone when its ancestor link is missing',
            input: {
                chains: [
                    [
                        {
                            name: 'render',
                            kind: CodeNodeKind.Property,
                        },
                        {
                            name: 'track',
                            kind: CodeNodeKind.Call,
                        },
                    ],
                ],
                before: 'export function other() {}\nexport const element = {render() {}};\n',
                after: 'export function other() {\n    track(1);\n}\nexport const element = {render() {}};\n',
            },
            expect: {
                staged: [],
                unstaged: [
                    '-export function other() {}',
                    '+export function other() {',
                    '+    track(1);',
                    '+}',
                ],
            },
        },
        {
            it: 'stages a match inside its ancestor link',
            input: {
                chains: [
                    [
                        {
                            name: 'render',
                            kind: CodeNodeKind.Property,
                        },
                        {
                            name: 'track',
                            kind: CodeNodeKind.Call,
                        },
                    ],
                ],
                before: 'export const element = {\n    render() {\n        return 1;\n    },\n};\n',
                after: 'export const element = {\n    render() {\n        track(1);\n        return 1;\n    },\n};\n',
            },
            expect: {
                staged: [
                    '+        track(1);',
                ],
                unstaged: [],
            },
        },
        {
            it: 'leaves a match that arrives inside a block of other new code',
            input: {
                chains: trackCall,
                before: 'export const one = 1;\n',
                after: 'export const one = 1;\n\nexport function added() {\n    track(1);\n}\n',
            },
            expect: {
                staged: [],
                unstaged: [
                    '+export function added() {',
                    '+    track(1);',
                    '+}',
                ],
            },
        },
    ]);

    it('skips a brand-new file', async () => {
        const repo = createTestRepo();
        try {
            repo.write({
                'src/other.ts': 'export const other = 1;\n',
            });
            const reviewBase = repo.commitAll('base');
            repo.write({
                'src/new.ts': 'analytics.track(1);\n',
            });
            await createIgnoredCodeRule({
                name: 'test-set/ignored',
                commitMessage: 'Commit ignored code',
                chains: trackCall,
            }).run({
                git: repo.git,
                reviewBase,
                excludePathspecs: [],
            });
            assert.deepEquals(repo.stagedFiles(), []);
        } finally {
            repo.cleanup();
        }
    });

    it('rejects a chain with no links', () => {
        assert.throws(
            () => {
                return createIgnoredCodeRule({
                    name: 'test-set/ignored',
                    commitMessage: 'Commit ignored code',
                    chains: [
                        [],
                    ],
                });
            },
            {
                matchMessage: 'empty chain',
            },
        );
    });
});
