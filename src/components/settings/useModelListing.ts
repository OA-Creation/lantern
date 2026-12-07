import { useEffect, useRef, useState } from "react";
import { ModelListError, type AiModelList } from "./ai-profile";
import { sortForPicking } from "./model-pick-order";

/**
 * What a service offers, asked for as soon as its address and key are in —
 * on a paste, not a button — and asked again when they change or on
 * `retry`. Shared by 接入服务, 添加模型 and onboarding step 3, so each says
 * the same thing when the list cannot be had (P0-b: the real reason, the
 * service's words; typing a name only when the service gives no list).
 *
 * `key` names what the list depends on; `list` is read when it changes.
 */
export function useModelListing(ready: boolean, key: string, list: () => Promise<string[]>) {
  const [models, setModels] = useState<string[] | null>(null);
  const [listing, setListing] = useState(false);
  const [error, setError] = useState<AiModelList | null>(null);
  const [attempt, setAttempt] = useState(0);
  const request = useRef(0);
  const listRef = useRef(list);
  useEffect(() => {
    listRef.current = list;
  });

  useEffect(() => {
    if (!ready) return;
    const mine = ++request.current;
    const timer = setTimeout(() => {
      setListing(true);
      setError(null);
      listRef.current()
        .then((ids) => {
          if (mine === request.current) setModels(sortForPicking(ids));
        })
        .catch((failure: unknown) => {
          if (mine !== request.current) return;
          setModels(null);
          setError(failure instanceof ModelListError ? failure.list : { models: [], error_kind: "network" });
        })
        .finally(() => {
          if (mine === request.current) setListing(false);
        });
    }, 400);
    return () => clearTimeout(timer);
  }, [ready, key, attempt]);

  /** Forget the list: another service was chosen. */
  const reset = () => {
    request.current += 1;
    setModels(null);
    setError(null);
    setListing(false);
  };
  return { models, setModels, listing, error, retry: () => setAttempt((value) => value + 1), reset };
}
