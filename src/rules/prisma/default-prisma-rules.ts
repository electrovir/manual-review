import {type RuleSet} from '../rule-shapes.js';
import {spreadsMovedIntoAndRule} from './spreads-moved-into-and.js';

/**
 * Rules for Prisma queries: `where` spreads moved into an `AND` list.
 *
 * @category Util
 */
export const defaultPrismaRules: RuleSet = {
    name: 'prisma',
    rules: [
        spreadsMovedIntoAndRule,
    ],
};
