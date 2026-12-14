import {createWholeFileRule} from '../factories/create-whole-file-rule.js';
import {type RuleSet} from '../rule-shapes.js';
import {fileRenamesRule} from './file-renames.js';
import {whitespaceOnlyRule} from './whitespace-only.js';
import {widespreadLinesRule} from './widespread-lines.js';

/**
 * Rules for any language: test files, file renames, lines repeated across many files, and
 * whitespace-only changes. The default when a repo config sets no `ruleSets`.
 *
 * @category Util
 */
export const defaultGenericRules: RuleSet = {
    name: 'generic',
    rules: [
        createWholeFileRule({
            name: 'generic/test-files',
            commitMessage: 'Commit all tests',
            /**
             * Glob magic keeps `*` inside one path segment, so a test's output folder (Playwright's
             * `<file>.test.ts-screenshots/`) stays up for review.
             */
            pathspecs: [
                ':(glob)**/*.test.*',
                ':(glob)**/*.spec.*',
            ],
        }),
        fileRenamesRule,
        widespreadLinesRule,
        whitespaceOnlyRule,
    ],
};
