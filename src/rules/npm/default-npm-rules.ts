import {type RuleSet} from '../rule-shapes.js';
import {packageBumpsRule} from './package-bumps.js';

/**
 * Rules for npm packages: dependency version bumps in `package.json`, with their
 * `package-lock.json`.
 *
 * @category Util
 */
export const defaultNpmRules: RuleSet = {
    name: 'npm',
    rules: [
        packageBumpsRule,
    ],
};
