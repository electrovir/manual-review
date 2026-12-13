import {CodeNodeKind, createIgnoredCodeRule} from '../factories/create-ignored-code-rule.js';

/**
 * Stages element-vir test id plumbing: a `testIds: [...]` property, `testId(...)` attachments in
 * templates, and `testId` or `testIds` entering a parameter list or an import.
 *
 * @category Util
 */
export const testIdsRule = createIgnoredCodeRule({
    name: 'vir/test-ids',
    commitMessage: 'Commit test id changes',
    chains: [
        [
            {
                name: 'testIds',
                kind: CodeNodeKind.Property,
            },
        ],
        [
            {
                name: 'testId',
                kind: CodeNodeKind.Call,
            },
        ],
        [
            {
                name: 'testIds',
                kind: CodeNodeKind.Parameter,
            },
        ],
        [
            {
                name: 'testId',
                kind: CodeNodeKind.Import,
            },
        ],
        [
            {
                name: 'testIds',
                kind: CodeNodeKind.Import,
            },
        ],
    ],
});
