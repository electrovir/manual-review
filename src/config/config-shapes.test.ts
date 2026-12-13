import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {defineManualReviewConfig} from './config-shapes.js';

describe(defineManualReviewConfig.name, () => {
    it('returns the config it was given', () => {
        const config = {
            alwaysReview: [
                'src/**',
            ],
        };

        assert.strictEquals(defineManualReviewConfig(config), config);
    });
});
