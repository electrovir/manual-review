# manual-review

Hand-review a pull request in your own editor. It commits away every change you don't need to read (tests, renames, moved code, whitespace), so the diff left over is only the code that matters. Type review comments into the code, then post them all as your review with one command.

## Install

```sh
npm i -g manual-review
```

It uses your forge CLI's login (such as `gh`), so log in there first.

## Usage

-   Start a review from any folder. It's set up in a copy of its own, so no checkout of yours is touched. Run from outside a checkout of the pull request's repo, the first review clones that repo, which takes a while for a big one. Inside a checkout, leave out the URL to take the next pull request waiting on you.

    ```sh
    manual-review start https://github.com/owner/repo/pull/123
    ```

-   Open the review copy it prints in your editor.

-   Read the diff there and type comments above any line:

    ```TypeScript
    // pr: this throws on an empty list
    const first = items[0].name;
    ```

-   Post them from the review copy with a verdict: `approve`, `request-changes`, or `comment`.

    ```sh
    manual-review request-changes 'A few edge cases.'
    ```

Run `manual-review --help` for every command and flag.

## Config

`manual-review init` writes a starter config to `configs/manual-review.config.ts`, or to the path given with `--config`. Pick the rule sets for your stack there: `defaultGenericRules`, `defaultTypeScriptRules`, `defaultNpmRules`, `defaultPrismaRules`, `defaultCssRules`, or `defaultVirRules`. The repo needs `manual-review` as a dev dependency for that file to import it. A review started from outside a checkout of the repo doesn't read that file, so give it with `--config`.

## Security

`manual-review` runs code from the pull request on your machine. Commands run from a review copy load `configs/manual-review.config.ts` from that copy, and the copy holds the pull request's files. A pull request that changes that file, or the `setupCommand` in it, runs whatever it wants as you. No rule commits away a change to a repo config file in `configs/` or the repo root, so it's always up for review. Only review pull requests from people you trust.

## API

Everything the CLI does is on the `ManualReview` class:

<!-- example-link: src/readme-examples/review.example.ts -->

```TypeScript
import {ManualReview, ReviewVerdict} from 'manual-review';

const manualReview = new ManualReview({
    repoDir: '/path/to/repo',
});

const review = await manualReview.start({
    pr: 'https://github.com/owner/repo/pull/123',
});

await new ManualReview({
    repoDir: review.copyPath,
}).submit({
    verdict: ReviewVerdict.Approve,
});
```

Full docs: https://electrovir.github.io/manual-review
