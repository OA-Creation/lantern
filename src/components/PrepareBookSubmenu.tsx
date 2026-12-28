import { useId, useState } from "react";
import { useTranslation } from "react-i18next";

import { isPaletteRowActivation } from "./command-palette/palette-model";
import { prepareWholeBookLabel, type ChapterChoice, type ShelfAutoActions, type ShelfAutoView } from "../hooks/useShelfAutoStatus";
import type { OnPrepare } from "./ShelfChapterDetails";
import { chapterDigits, chapterUnit, formatRuns, nextRun, typedRun } from "../utils/shelfChapters";

export const PREPARE_SUBMENU_WIDTH = 272;

/** What 「整理这本书」 offers for one book. */
export interface PrepareMenu {
  view: ShelfAutoView | null;
  actions: ShelfAutoActions;
  onPrepare: OnPrepare;
}

const ROW = "flex h-8 touch:h-11 w-full items-center justify-between gap-3 rounded-[var(--radius-item)] px-3 text-left cursor-pointer hover:bg-accent-bg transition-colors";

function Row({ label, hint, onClick }: { label: string; hint?: string; onClick: () => void }) {
  return (
    <button type="button" className={ROW} onClick={onClick}>
      <span className="shrink-0 text-body font-medium text-text-primary">{label}</span>
      {hint && <span className="truncate text-body tabular-nums text-text-secondary">{hint}</span>}
    </button>
  );
}

const Divider = () => <div className="mx-3 my-1.5 h-px bg-border/80" />;

/** The inside of the submenu; its place and its hover belong to the menu. */
export default function PrepareBookSubmenu({ bookId, menu, choice, onClose }: {
  bookId: string;
  menu: PrepareMenu;
  choice: ChapterChoice | null;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { view } = menu;
  const chapters = view?.chapters;
  const unit = chapterUnit({ pages: choice?.pages ?? false }, t);
  const numbers = (run: [number, number]) => t("shelfAuto.range.numbers", { ranges: formatRuns([run], t), unit });
  const underWay = view !== null && !view.paused && ["running", "queued", "retrying"].includes(view.state);
  // Every chapter is part of the whole book, unless that rests.
  const wholeBook = view?.wholeBook === true && !view.paused;
  const canChoose = choice !== null && choice.count > 1;
  const runs = canChoose && !wholeBook
    ? [20, 50]
      .map((howMany) => nextRun(choice, howMany))
      .filter((run, index, all) => run !== null && (index === 0 || run[1] !== all[0]?.[1]))
    : [];
  return (
    <>
      {underWay && (
        <Row
          label={t("shelfAuto.pause")}
          hint={chapters?.current === undefined ? undefined : t("shelfAuto.range.current", { number: chapters.current, unit })}
          onClick={() => { onClose(); menu.actions.pause(bookId); }}
        />
      )}
      {view?.paused && (
        <Row
          label={t("shelfAuto.goOn")}
          hint={chapters && chapters.count > 0
            ? t("shelfAuto.range.line.paused", { done: chapters.done, total: chapters.total, unit })
            : t("shelfAuto.paused")}
          onClick={() => { onClose(); menu.actions.goOn(bookId); }}
        />
      )}
      {(underWay || view?.paused) && <Divider />}
      <Row
        label={prepareWholeBookLabel(t, i18n.language)}
        hint={canChoose ? numbers([1, choice.count]) : undefined}
        onClick={() => menu.onPrepare(null)}
      />
      {runs.map((run) => run && (
        <Row
          key={run[1]}
          label={t(chapters ? "shelfAuto.range.next" : "shelfAuto.range.ahead", { amount: run[1] - run[0] + 1, unit })}
          hint={numbers(run)}
          onClick={() => menu.onPrepare(run)}
        />
      ))}
      {canChoose && !wholeBook && (
        <>
          <Divider />
          <TypedRange choice={choice} unit={unit} onPrepare={menu.onPrepare} />
        </>
      )}
    </>
  );
}

function TypedRange({ choice, unit, onPrepare }: { choice: ChapterChoice; unit: string; onPrepare: OnPrepare }) {
  const { t } = useTranslation();
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [typing, setTyping] = useState(false);
  const problemId = useId();
  const { run, problem } = typedRun(first, last, choice.count, typing);
  const start = () => {
    setTyping(false);
    if (run) onPrepare(run);
  };
  const wrong = {
    first: problem === "fromOne" ? Number(first || 1) === 0 : problem === "pastEnd" && Number(first) > choice.count,
    last: problem === "swapped" || (problem === "fromOne" ? Number(last || 1) === 0 : problem === "pastEnd" && Number(last) > choice.count),
  };
  const box = (which: "first" | "last") => (
    <input
      value={which === "first" ? first : last}
      onChange={(event) => {
        (which === "first" ? setFirst : setLast)(chapterDigits(event.target.value));
        setTyping(true);
      }}
      onBlur={() => setTyping(false)}
      onKeyDown={(event) => {
        if (isPaletteRowActivation(event.nativeEvent)) start();
      }}
      inputMode="numeric"
      autoComplete="off"
      aria-label={t(which === "first" ? "bookMenu.firstNumber" : "bookMenu.lastNumber")}
      aria-invalid={wrong[which]}
      aria-describedby={problem ? problemId : undefined}
      placeholder={t(which === "first" ? "bookMenu.firstNumber" : "bookMenu.lastNumber")}
      className={`h-8 touch:h-11 w-[74px] min-w-0 rounded-[10px] bg-bg-input text-center text-body tabular-nums text-text-primary outline-none placeholder:text-text-muted focus:ring-[1.5px] focus:ring-inset ${wrong[which] ? "ring-[1.5px] ring-inset ring-danger focus:ring-danger" : "focus:ring-accent"}`}
    />
  );
  return (
    <div className="px-3 pb-2.5 pt-1.5">
      <p className="text-body font-medium text-text-primary">
        {t(choice.pages ? "bookMenu.choosePages" : "bookMenu.chooseChapters")}
      </p>
      <div className="mt-2 flex items-center">
        {box("first")}
        <span aria-hidden="true" className="w-[22px] text-center text-body text-text-secondary">–</span>
        {box("last")}
        <button
          type="button"
          disabled={!run}
          onClick={start}
          className="ml-auto h-8 touch:h-11 rounded-[10px] px-3.5 text-body font-medium transition-colors enabled:cursor-pointer enabled:bg-accent enabled:text-on-accent enabled:hover:opacity-90 disabled:text-text-muted disabled:opacity-70"
        >
          {t("bookMenu.startRange")}
        </button>
      </div>
      {problem && (
        <p id={problemId} role="alert" className="mt-2 text-caption text-danger-text">
          {t(`shelfAuto.range.problem.${problem}`, { amount: choice.count, unit })}
        </p>
      )}
    </div>
  );
}
