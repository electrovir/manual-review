import {assert} from '@augment-vir/assert';
import {describe, it} from '@augment-vir/test';
import {FakeForge} from './fake-forge.mock.js';

describe(FakeForge.name, () => {
    it('throws for a method the review poster never calls', () => {
        const forge = new FakeForge({
            capabilities: [],
            changedFiles: [],
        });

        assert.throws(() => forge.getRateLimit(), {
            matchMessage: 'does not implement',
        });
    });
});
