import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {createTestRepo} from '../../git/test-repo.mock.js';
import {readStagedDiff} from '../factories/staged-diff.mock.js';
import {testIdsRule} from './test-ids.js';

const elementBefore = `export const ExampleThing = defineElement<{value: string}>()({
    tagName: 'example-thing',
    styles: css\`
        :host {
            display: flex;
        }
    \`,
    render({inputs, state}) {
        return html\`
            <div class="row">\${inputs.value}</div>
            <span
                class="tail"
            ></span>
        \`;
    },
});
`;

async function stageTestIds(files: Readonly<{before: string; after: string; path: string}>) {
    const repo = createTestRepo();
    try {
        repo.write({
            [files.path]: files.before,
        });
        const reviewBase = repo.commitAll('base');
        repo.write({
            [files.path]: files.after,
        });
        await testIdsRule.run({
            git: repo.git,
            reviewBase,
            excludePathspecs: [],
        });
        return readStagedDiff(repo);
    } finally {
        repo.cleanup();
    }
}

describe('testIdsRule', () => {
    it('stages the test id array, the attachments, and the parameter, leaving the real change', async () => {
        const result = await stageTestIds({
            path: 'src/example-thing.element.ts',
            before: elementBefore,
            after: elementBefore
                .replace(
                    "    tagName: 'example-thing',\n",
                    "    tagName: 'example-thing',\n    testIds: [\n        'row',\n        'tail',\n    ],\n",
                )
                .replace('display: flex;', 'display: grid;')
                .replace('render({inputs, state})', 'render({inputs, state, testIds})')
                .replace('<div class="row">', '<div class="row" ${testId(testIds.row)}>')
                .replace(
                    '                class="tail"\n',
                    '                class="tail"\n                ${testId(testIds.tail)}\n',
                ),
        });

        assert.deepEquals(result, {
            staged: [
                '+    testIds: [',
                "+        'row',",
                "+        'tail',",
                '+    ],',
                '-    render({inputs, state}) {',
                '+    render({inputs, state, testIds}) {',
                '-            <div class="row">${inputs.value}</div>',
                '+            <div class="row" ${testId(testIds.row)}>${inputs.value}</div>',
                '+                ${testId(testIds.tail)}',
            ],
            unstaged: [
                '-            display: flex;',
                '+            display: grid;',
            ],
        });
    });

    it('stages a test id specifier added to an existing multi-line import', async () => {
        const importBefore = `import {
    css,
    html,
    type HtmlInterpolation,
} from 'element-vir';

export const value = 1;
`;
        const result = await stageTestIds({
            path: 'src/shared.ts',
            before: importBefore,
            after: importBefore
                .replace(
                    '    type HtmlInterpolation,\n',
                    '    type HtmlInterpolation,\n    type testId,\n',
                )
                .replace('export const value = 1;', 'export const value = 2;'),
        });

        assert.deepEquals(result, {
            staged: [
                '+    type testId,',
            ],
            unstaged: [
                '-export const value = 1;',
                '+export const value = 2;',
            ],
        });
    });

    it('leaves test ids that arrive with a new block alone', async () => {
        const result = await stageTestIds({
            path: 'src/registry.ts',
            before: 'export const one = 1;\n',
            after: `export const one = 1;

export const ExampleThing = defineElement()({
    tagName: 'example-thing',
    testIds: [
        'row',
    ],
});
`,
        });

        assert.deepEquals(result.staged, []);
    });
});
