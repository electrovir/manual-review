import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {ManualReviewError} from '../errors/manual-review.error.js';
import {createWholeFileRule} from '../rules/factories/create-whole-file-rule.js';
import {defaultGenericRules} from '../rules/generic/default-generic-rules.js';
import {type OrderReviewCandidates} from './config-shapes.js';
import {
    defaultBranchNameTemplate,
    defaultMarkerTriggers,
    resolveRepoConfig,
    resolveUserConfig,
} from './resolve-config.js';

const defaultReviewCopiesDir = '/state/manual-review';

describe(resolveRepoConfig.name, () => {
    it('fills every default for an empty config', () => {
        assert.deepEquals(resolveRepoConfig({}), {
            forge: undefined,
            loadCodeOwners: undefined,
            orderReviewCandidates: undefined,
            ruleSets: [
                defaultGenericRules,
            ],
            alwaysReview: [],
            setupCommand: undefined,
            markerTriggers: [
                ...defaultMarkerTriggers,
            ],
        });
    });

    it('keeps an orderReviewCandidates function', () => {
        const orderReviewCandidates: OrderReviewCandidates = ({candidates}) => {
            return candidates;
        };

        assert.strictEquals(
            resolveRepoConfig({
                orderReviewCandidates,
            }).orderReviewCandidates,
            orderReviewCandidates,
        );
    });

    it('rejects unknown keys', () => {
        assert.throws(
            () => {
                return resolveRepoConfig({
                    ruleSet: [],
                });
            },
            {
                matchConstructor: ManualReviewError,
            },
        );
    });

    it('rejects two rules with the same name, naming both sets', () => {
        const rule = createWholeFileRule({
            name: 'shared/name',
            commitMessage: 'Commit things',
            pathspecs: [
                '*.thing',
            ],
        });
        assert.throws(
            () => {
                return resolveRepoConfig({
                    ruleSets: [
                        {
                            name: 'first',
                            rules: [
                                rule,
                            ],
                        },
                        {
                            name: 'second',
                            rules: [
                                rule,
                            ],
                        },
                    ],
                });
            },
            {
                matchConstructor: ManualReviewError,
                matchMessage:
                    "Rule 'shared/name' is in both rule set 'first' and rule set 'second'. Rule names must be unique.",
            },
        );
    });

    it('rejects a rule whose run is not a function', () => {
        assert.throws(
            () => {
                return resolveRepoConfig({
                    ruleSets: [
                        {
                            name: 'bad',
                            rules: [
                                {
                                    name: 'bad/rule',
                                    phase: 'cleanup',
                                    run: 'not a function',
                                },
                            ],
                        },
                    ],
                });
            },
            {
                matchConstructor: ManualReviewError,
            },
        );
    });
});

describe(resolveUserConfig.name, () => {
    it('fills every default for an empty config', () => {
        assert.deepEquals(
            resolveUserConfig({
                rawUserConfig: {},
                defaultReviewCopiesDir,
            }),
            {
                branchNameTemplate: defaultBranchNameTemplate,
                reviewCopiesDir: defaultReviewCopiesDir,
                enabledOptInRules: [],
            },
        );
    });

    it('rejects a branchNameTemplate without {head}', () => {
        assert.throws(
            () => {
                return resolveUserConfig({
                    rawUserConfig: {
                        branchNameTemplate: 'review__{reviewer}',
                    },
                    defaultReviewCopiesDir,
                });
            },
            {
                matchConstructor: ManualReviewError,
            },
        );
    });

    it('rejects a relative reviewCopiesDir and keeps an absolute one', () => {
        assert.throws(
            () => {
                return resolveUserConfig({
                    rawUserConfig: {
                        reviewCopiesDir: '~/reviews',
                    },
                    defaultReviewCopiesDir,
                });
            },
            {
                matchConstructor: ManualReviewError,
                matchMessage: 'must be an absolute path',
            },
        );
        assert.strictEquals(
            resolveUserConfig({
                rawUserConfig: {
                    reviewCopiesDir: '/user/reviews',
                },
                defaultReviewCopiesDir,
            }).reviewCopiesDir,
            '/user/reviews',
        );
    });
});
