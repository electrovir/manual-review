import {collapseWhiteSpace} from '@augment-vir/common';
import {type MarkerMatcher} from '../markers/markers.js';

/**
 * Every run of whitespace collapsed to one space, and the `*` that starts each line inside a block
 * comment dropped: everything a formatter is free to move. Re-wrapping a JSDoc block moves those
 * leading stars to other words, so whitespace alone would read the re-wrap as an edit.
 */
function normalizeFormatting(lines: ReadonlyArray<string>) {
    return collapseWhiteSpace(
        lines
            .join('\n')
            .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/\n[ \t]*\*(?!\/)/g, '\n')),
    );
}

/**
 * True when the file's code is untouched once its review comments are taken out, whatever line each
 * piece of it now sits on.
 *
 * Typing a marker into the middle of an expression makes the formatter reflow the code around it,
 * so a line the reviewer never touched shows up in the diff as one line deleted and two added. That
 * is not the accidental edit the stray check exists to catch, and there is no way to tell it apart
 * line by line, because the code did move. Comparing the whole file with the comments cut out and
 * the whitespace collapsed is what does tell it apart: a real edit changes the code text, and a
 * reflow cannot.
 *
 * @category Internal
 */
export function isOnlyReflow({
    content,
    headContent,
    markerLines,
    matcher,
}: Readonly<{
    content: ReadonlyArray<string>;
    /** The file at the head the reviewer read. Empty when the head doesn't have the file. */
    headContent: ReadonlyArray<string>;
    /** 1-based lines that are review comments or blank lines separating them. */
    markerLines: ReadonlySet<number>;
    matcher: Readonly<MarkerMatcher>;
}>) {
    if (!headContent.length) {
        return false;
    }
    const codeOnly = content.map((text, index) => {
        return markerLines.has(index + 1) ? (matcher.matchMarker(text)?.codeBefore ?? '') : text;
    });
    return normalizeFormatting(codeOnly) === normalizeFormatting(headContent);
}
