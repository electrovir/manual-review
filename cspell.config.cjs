const {baseConfig} = require('@virmator/spellcheck/configs/cspell.config.base.cjs');

module.exports = {
    ...baseConfig,
    ignorePaths: [
        ...baseConfig.ignorePaths,
    ],
    words: [
        ...baseConfig.words,
        'cacheinfo',
        'inlines',
        'numstat',
        'pathspec',
        'pathspecs',
        'refspec',
        'reindent',
        'unparseable',
        'unposted',
        'unreviewed',
    ],
};
