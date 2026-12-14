# Text books render a window, not the whole book

`TextBookReader` used to lay a TXT/Markdown/HTML book out as one `<article>`:
every block of the book in the DOM, paginated as one CSS multi-column flow.
In the Tart VM a 5 MB TXT froze the window for 16 s on open and a 20 MB one for
over a minute; `get_text_book_document` itself takes 15–30 ms. The time was all
DOM and multi-column layout.

Now only a window of the book is in the DOM (`src/components/text-book-window.ts`).

## Segments

The book's blocks are cut into **segments**:

- at every heading with `starts_page` — the paginated layout forces a column
  break there (`break-before: column`), so a segment lays out the same whatever
  is rendered in front of it. (Until this change the heading also carried
  `page-break-before: always`, which React writes after `break-before` and which
  turns it into `break-before: page` — ignored by WebKit inside columns. Most
  chapters therefore ran on mid-page, against the spec in
  `archive/reader-layout-upgrades-and-settings-ui-fixes.md`. They now start a
  new page as specified; this is the one intended visible change);
- inside a chapter longer than `SEGMENT_SOFT_CHARS` (40,000 characters), at the
  paragraph boundary past each 40,000 characters. That cut also starts a new
  column. It is the one visible difference from the old renderer: a very long
  chapter (or a headingless book) gets a short page every 40,000 characters.

## The window

The window is a run of segments: the reader's segment plus at least
`WINDOW_MARGIN_CHARS` of text on each side. Reading on keeps it until a side has
less than `WINDOW_MIN_MARGIN_CHARS`, or a segment lies wholly `WINDOW_TRIM_CHARS`
away.

- **Text after the reader** can be added or dropped at any time: nothing on
  screen moves.
- **Text in front** moves what is on screen. That change waits until scrolling
  has settled (200 ms without a scroll event, and no smooth scroll in flight),
  unless the reader is about to run out of text. Before it, the block the reader
  is in is measured; after the commit, a layout effect scrolls it back to the
  same place — a whole number of spreads in paginated mode, so pages stay locked
  to integer offsets.
- **Spacer columns.** Paginated, a window that starts inside the book begins with
  an empty column (a 1px block with `break-after: column`; WebKit ignores a
  forced break after nothing at all). Mid-book, WebKit truncates the top margin
  of a block its own forced break moved to a new column, but keeps it after a
  spacer's break, so the window's first block gets `margin-top: 0` outright and
  lays out exactly as it does mid-book. On a two-page spread, a change in front by an odd number of
  pages would swap every page's side; `lead` adds or removes one more empty
  column so the pairing never changes. Spread 0 is never shown while the window
  starts inside the book: a page turn there grows the window first. The one
  place an empty page can show is the book's very first spread, when a book
  reopened mid-way on a two-page spread is paged all the way back and keeping
  the pairing needs it there.
- **The book's end.** The scroller is as wide as the columns, so on a two-page
  spread after an odd number of columns it ended half a spread short and the
  settle snap rounded that back: the last page never showed. While the window
  holds the book's end it closes with an empty block, which on a two-page
  spread after an odd number of columns starts a column of its own
  (`paginatedSpreads`, `needsTailColumn`). In paginated mode each column spans
  the full page slot (`column-count` with `column-gap: 0`) and the horizontal
  gutter sits as padding inside each `<section>`, rather than on `<article>`
  and `column-gap`: WebKit's `scrollWidth` then stops at the end of the last
  column's slot instead of a padding short of it, so the book's last spread
  lands at an exact integer multiple of the viewport width in both single-page
  and two-page layouts, odd or even. Mid-book,
  a turn onto the window's last spread, which the scroller cannot show whole,
  grows the window first.
- **Jumps** (contents, search, highlights, the scrubber, restoring the saved
  place) to a place outside the window render the window around it, then jump
  without a smooth scroll — there is no laid-out path to travel along.
- **Page turns** past either edge grow the window, then turn.

## Page numbers

Pages are counted within the chapter (the run between two page-starting
headings), as the EPUB reader counts them within its section; the whole book's
page count is never laid out. A chapter longer than the window is counted
exactly where it is rendered and estimated from the same pages' density where it
is not. Before this change a text book's 「本章还剩 N 页」 counted the rest of the
whole book.
