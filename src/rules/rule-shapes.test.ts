import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {checkValidShape} from 'object-shape-tester';
import {RulePhase, ruleShape} from './rule-shapes.js';

describe('ruleShape', () => {
    it('accepts a rule whose run is a function', () => {
        assert.isTrue(
            checkValidShape(
                {
                    name: 'test-set/rule',
                    phase: RulePhase.Cleanup,
                    run() {},
                },
                ruleShape,
            ),
        );
    });

    it('rejects a rule whose run is not a function', () => {
        assert.isFalse(
            checkValidShape(
                {
                    name: 'test-set/rule',
                    phase: RulePhase.Cleanup,
                    run: 'not a function',
                },
                ruleShape,
            ),
        );
    });

    it('defaults run to a no-op', () => {
        assert.isUndefined(ruleShape.default.run({} as never));
    });
});
