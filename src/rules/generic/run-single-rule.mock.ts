import {type TestRepo} from '../../git/test-repo.mock.js';
import {type Rule} from '../rule-shapes.js';
import {runRules} from '../run-rules.js';

/**
 * Runs the real rule runner with only `rule` in a one-rule set, so tests see the commit flow a repo
 * config would get.
 *
 * @category Internal
 */
export async function runSingleRule({
    repo,
    reviewBase,
    rule,
    alwaysReview = [],
}: Readonly<{
    repo: Pick<TestRepo, 'git'>;
    reviewBase: string;
    rule: Readonly<Rule>;
    alwaysReview?: ReadonlyArray<string>;
}>) {
    return await runRules({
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
