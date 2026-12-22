import {type SelectFrom} from '@augment-vir/common';
import {type TestRepo} from '../../git/test-repo.mock.js';
import {type Rule} from '../rule-shapes.js';
import {runRules} from '../run-rules.js';

/**
 * Runs the real rule runner with only `rule` in a one-rule set, so tests see the commit flow a
 * rules config would get.
 *
 * @category Internal
 */
export async function runSingleRule({
    repo,
    reviewBase,
    rule,
    alwaysReview = [],
}: Readonly<{
    repo: SelectFrom<TestRepo, {git: true}>;
    reviewBase: string;
    rule: Readonly<Rule>;
    alwaysReview?: ReadonlyArray<string>;
}>) {
    return await runRules({
        configPaths: [],
        git: repo.git,
        reviewBase,
        ruleSets: [
            {
                name: 'test-set',
                rules: [
                    rule,
                ],
            },
        ],
        alwaysReview,
        enabledOptInRules: [],
        ownedFiles: undefined,
    });
}
