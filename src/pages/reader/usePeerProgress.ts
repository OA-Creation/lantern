import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { getBook } from "../../hooks/useBooks";
import type { ReadingProgressWriter } from "./reading-progress-writer";
import { peerPositionAhead, type PeerPosition, type ReaderPosition } from "./peer-progress";

export type { PeerPosition };

interface Options {
  bookId: string | undefined;
  writer: ReadingProgressWriter;
  /** The location the book opened at, read from the library. */
  openedCfi: string | null | undefined;
  /** Where the reader is now; null until the book has laid out. */
  currentPosition: () => ReaderPosition | null;
  /** Go to a location, keeping a way back. */
  navigate: (cfi: string) => void;
}

/**
 * Continue where another device left off (handoff).
 *
 * The reader reads the stored position once, when the book opens. A sync tick
 * that lands another device's newer position while the book is open used to
 * go unnoticed, and the next page turn here saved the old place with a newer
 * clock, overwriting the other device's progress everywhere. Now, after each
 * tick that applied peer data (`sync-applied`), the stored position is read
 * again; when it is another device's and further on, the reader is offered a
 * jump there, and nothing behind it is written until they answer or read past
 * it. Never jumps by itself: the page under the reader's eyes stays put.
 */
export function usePeerProgress({ bookId, writer, openedCfi, currentPosition, navigate }: Options) {
  // Keyed by book, so a notice never outlives the book it was about.
  const [offer, setOffer] = useState<{ bookId: string; position: PeerPosition } | null>(null);
  const peer = offer && offer.bookId === bookId ? offer.position : null;
  const openedRef = useRef(openedCfi ?? null);
  const positionRef = useRef(currentPosition);
  useLayoutEffect(() => {
    openedRef.current = openedCfi ?? null;
    positionRef.current = currentPosition;
  });

  useEffect(() => {
    if (!bookId) return;
    const setPeer = (position: PeerPosition | null) => setOffer(position && { bookId, position });
    let cancelled = false;
    let checking = 0;
    const check = () => {
      const ticket = ++checking;
      void getBook(bookId).then((stored) => {
        if (cancelled || ticket !== checking) return;
        const current = positionRef.current();
        if (!current) return;
        const ahead = peerPositionAhead(
          stored,
          current,
          (cfi) => cfi === openedRef.current || writer.knows(bookId, cfi),
        );
        if (ahead) {
          writer.holdBelow(bookId, ahead.progress);
          setPeer(ahead);
        } else if (writer.isHeld(bookId)) {
          // The other device went back behind this page: nothing left to offer.
          writer.releaseHold(bookId, true);
          setPeer(null);
        }
      }, () => {});
    };
    writer.onHoldReleased((released) => {
      if (released === bookId) setPeer(null);
    });
    const unlisten = listen("sync-applied", check);
    return () => {
      cancelled = true;
      writer.onHoldReleased(null);
      // Leaving with the question open keeps the other device's position.
      writer.releaseHold(bookId, false);
      unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [bookId, writer]);

  const jump = useCallback(() => {
    if (!bookId || !peer) return;
    writer.releaseHold(bookId, false);
    writer.setBaseline(bookId, peer.progress, peer.cfi);
    setOffer(null);
    navigate(peer.cfi);
  }, [bookId, navigate, peer, writer]);

  const stay = useCallback(() => {
    if (!bookId) return;
    const current = positionRef.current();
    writer.releaseHold(bookId, true, current?.cfi ? { progress: current.progress, cfi: current.cfi } : undefined);
    setOffer(null);
  }, [bookId, writer]);

  return { peer, jump, stay };
}
