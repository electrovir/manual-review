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

A repo has two config files: the init config and the rules config. Every command reads them from the review copy, as the pull request has them. Each one is looked for in `configs/` and then the repo root.

The init config, `manual-review-init.config.json`, gets the review copy ready. It's always JSON, so it loads before any dependencies are installed:

```json
{
    "setupCommand": "npm ci"
}
```

-   `setupCommand`: a shell command that `start` runs in the review copy before it loads the rules config. If it fails, so does `start`.
-   `rulesConfigPath`: where the rules config is, relative to this JSON file, when it isn't at its default path.

The rules config, `manual-review.config.ts`, holds everything else, such as which rules run. `manual-review init` writes a starter one to the init config's `rulesConfigPath`, else to `configs/`, or to the path given with `--rules-config`. Pick the rule sets for your stack there: `defaultGenericRules`, `defaultTypeScriptRules`, `defaultNpmRules`, `defaultPrismaRules`, `defaultCssRules`, or `defaultVirRules`. The repo needs `manual-review` as a dev dependency for that file to import it, and a `setupCommand` that installs it.

Two settings are read from the checkout you run the command in instead, since they're needed before there's a review copy: `forge` and `orderReviewCandidates`.

To use other files, pass `--init-config` and `--rules-config`. A relative path is looked up in the review copy. `--rules-config` wins over the init config's `rulesConfigPath`.

## Security

`manual-review` runs code from the pull request on your machine. `start` runs the `setupCommand` in the review copy's `manual-review-init.config.json`. Every command that finds a review loads that review copy's `manual-review.config.ts`. The copy holds the pull request's files, so a pull request that changes either file, or anything they run, runs whatever it wants as you. No rule commits away a change to either file, so those changes are always up for review, but only after they have run. Only review pull requests from people you trust.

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
