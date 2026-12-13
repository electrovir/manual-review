import {type RuleSet} from '../rule-shapes.js';
import {commentOnlyFilesRule} from './comment-only-files.js';
import {importOnlyFilesRule} from './import-only-files.js';
import {importsRule, reorderedImportsRule} from './imports.js';
import {inlinedFunctionsAsValuesRule} from './inlined-functions-as-values.js';
import {inlinedFunctionsRule} from './inlined-functions.js';
import {movedDeclarationsRule} from './moved-declarations.js';
import {newFunctionMovesRule} from './new-function-moves.js';
import {renamesRule} from './renames.js';

/**
 * The rules that apply to TypeScript and JavaScript files.
 *
 * @category Util
 */
export const defaultTypeScriptRules: RuleSet = {
    name: 'typescript',
    rules: [
        importOnlyFilesRule,
        movedDeclarationsRule,
        newFunctionMovesRule,
        inlinedFunctionsRule,
        inlinedFunctionsAsValuesRule,
        renamesRule,
        importsRule,
        reorderedImportsRule,
        commentOnlyFilesRule,
    ],
};
