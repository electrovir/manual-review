import {createSmallFileRule} from '../factories/create-small-file-rule.js';
import {createWholeFileRule} from '../factories/create-whole-file-rule.js';
import {type RuleSet} from '../rule-shapes.js';
import {pickedObjectKeysRule} from './picked-object-keys.js';
import {testIdsRule} from './test-ids.js';

/**
 * Rules for element-vir, element-book, and `@augment-vir` code: element-book pages, small mock file
 * edits, element-vir test ids, and copied fields replaced by `pickObjectKeys` or `selectFrom`.
 *
 * @category Util
 */
export const defaultVirRules: RuleSet = {
    name: 'vir',
    rules: [
        createWholeFileRule({
            name: 'vir/book-pages',
            commitMessage: 'Commit element-book pages',
            pathspecs: [
                '*.book.ts',
                '*all-book-pages.ts',
            ],
        }),
        createSmallFileRule({
            name: 'vir/small-mocks',
            commitMessage: 'Commit small mock changes',
            pathspecs: [
                '*.mock.ts',
            ],
            maxChangedLines: 9,
        }),
        testIdsRule,
        pickedObjectKeysRule,
    ],
};
