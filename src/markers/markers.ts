import {escapeStringForRegExp} from '@augment-vir/common';

/**
 * A marker on one line, and whatever code comes before it.
 *
 * @category Internal
 */
export type MarkerMatch = {
    body: string;
    /** Empty for the ordinary marker that takes up a whole line. */
    codeBefore: string;
};

/**
 * Reads review markers out of source lines. Made by {@link createMarkerMatcher}.
 *
 * @category Internal
 */
export type MarkerMatcher = {
    /**
     * The marker on a line and whatever code comes before it, or `undefined` when the line holds no
     * marker. A marker typed onto the end of a line that already has code counts, and `codeBefore`
     * is that code, which stays when the marker is removed. The body is empty for a marker with
     * nothing after its keyword.
     */
    matchMarker(text: string): MarkerMatch | undefined;
    /**
     * The text of a line that continues the comment block above it, or `undefined` when the line
     * isn't a comment line or opens a new block comment.
     */
    matchContinuation(text: string): string | undefined;
};

/**
 * One review comment typed into the code: a marker line plus the comment lines that follow it.
 *
 * @category Internal
 */
export type MarkerBlock = {
    /** 1-based line number where the marker starts. */
    startLine: number;
    codeBefore: string;
    /** Every line of the block, with its 1-based line number. */
    lines: ReadonlyArray<
        Readonly<{
            lineNumber: number;
            text: string;
        }>
    >;
    body: string;
};

/** A line that only closes a block comment continues it with no text. */
const continuationPattern = /^\s*(?:\/\/|\*(?!\/)|\*\/\s*$)\s?(.*)$/;

/**
 * Creates the marker parser. A marker is a comment line whose text starts with one of
 * `markerTriggers`, case-insensitively. The trigger has to end where its word ends, so `// prefix:`
 * is prose, not a marker. A marker may also follow code on the same line.
 *
 * @category Internal
 */
export function createMarkerMatcher(markerTriggers: ReadonlyArray<string>): MarkerMatcher {
    const markerPattern = markerTriggers.length
        ? new RegExp(
              String.raw`^\s*(?:\/\/|\/\*|\*)\s*(?:${markerTriggers.map(escapeStringForRegExp).join('|')})(?![a-z0-9])[\s_-]*(?:comment|note|review)?\s*:?\s*(.*?)\s*(?:\*\/)?\s*$`,
              'i',
          )
        : /(?!)/;

    return {
        matchMarker(text) {
            const wholeLine = markerPattern.exec(text);
            if (wholeLine) {
                return {
                    body: wholeLine[1] || '',
                    codeBefore: '',
                };
            }
            /**
             * Every comment opener is tried, not just the first, so a `//` inside a string literal
             * earlier in the line does not hide the marker at the end of it.
             */
            const trailing = [...text.matchAll(/\/\/|\/\*/g)]
                .map((opener) => {
                    return {
                        codeBefore: text.slice(0, opener.index).trimEnd(),
                        marker: markerPattern.exec(text.slice(opener.index)),
                    };
                })
                .find((candidate) => candidate.marker && candidate.codeBefore.trim());
            return trailing
                ? {
                      body: trailing.marker?.[1] || '',
                      codeBefore: trailing.codeBefore,
                  }
                : undefined;
        },
        matchContinuation(text) {
            return text.trim().startsWith('/*')
                ? undefined
                : continuationPattern.exec(text)?.[1]?.trim().replace(/\*\/$/, '').trim();
        },
    };
}

/**
 * Every marker block among the `addedLines` of a file, in line order. A block with no body is not a
 * marker, so it's left out; its lines stay unclaimed. Only added lines count, and a block's comment
 * lines have to be added consecutively.
 *
 * @category Internal
 */
export function readMarkerBlocks({
    matcher,
    content,
    addedLines,
}: Readonly<{
    matcher: Readonly<MarkerMatcher>;
    /** The file's lines, split on `\n`, so a CRLF file's lines keep their `\r`. */
    content: ReadonlyArray<string>;
    /** 1-based line numbers. */
    addedLines: ReadonlyArray<number>;
}>): MarkerBlock[] {
    const sortedLines = addedLines.toSorted((first, second) => first - second);
    function textAt(lineNumber: number) {
        return content[lineNumber - 1] || '';
    }

    return sortedLines.reduce<MarkerBlock[]>((blocks, startLine, index) => {
        const marker = matcher.matchMarker(textAt(startLine));
        if (!marker) {
            return blocks;
        }

        const following = sortedLines.slice(index + 1);
        const continuationEnd = following.findIndex((lineNumber, offset) => {
            const text = textAt(lineNumber);
            return (
                lineNumber !== startLine + 1 + offset ||
                matcher.matchContinuation(text) == undefined ||
                !!matcher.matchMarker(text)
            );
        });
        const lineNumbers = [
            startLine,
            ...(continuationEnd === -1 ? following : following.slice(0, continuationEnd)),
        ];
        const body = [
            marker.body,
            ...lineNumbers
                .slice(1)
                .map((lineNumber) => matcher.matchContinuation(textAt(lineNumber))),
        ]
            .join('\n')
            .trim();

        return body
            ? [
                  ...blocks,
                  {
                      startLine,
                      codeBefore: marker.codeBefore,
                      lines: lineNumbers.map((lineNumber) => {
                          return {
                              lineNumber,
                              text: textAt(lineNumber),
                          };
                      }),
                      body,
                  },
              ]
            : blocks;
    }, []);
}
