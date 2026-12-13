import {createCssRule} from '../factories/create-css-rule.js';
import {type RuleSet} from '../rule-shapes.js';

/**
 * The opt-in trivial CSS rule with only standard CSS functions and keywords. Use
 * {@link createCssRule} instead to add a repo's own names.
 *
 * @category Util
 */
export const defaultCssRules: RuleSet = {
    name: 'css',
    rules: [
        createCssRule({
            name: 'css/trivial',
        }),
    ],
};
