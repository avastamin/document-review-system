import { useCallback, useEffect, useRef, useState } from "react";

// Why polling and not SSE or websockets: status only changes a few times per
// document (queued -> extracting -> extracted/failed) and only while work is
// in flight. A short poll that runs only during that window is simple, needs
// no extra server endpoint or connection management, and recovers by itself
// after an API or worker restart. A push channel is what we would add at
// thousands of documents (see the README).
const POLL_MS = 2000;

export type Resource<T> = {
  data: T | undefined;
  error: string | undefined;
  loading: boolean; // true only until the first answer
  refetch: () => void;
};

/**
 * Load `key` with `load`, and keep re-loading every 2 s while `shouldPoll`
 * says the data is still changing. Stops by itself when everything settles;
 * any refetch (after an upload, a retry or a review) starts it again.
 */
export function useResource<T>(key: string, load: () => Promise<T>, shouldPoll: (data: T) => boolean): Resource<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  const pollRef = useRef(shouldPoll);
  loadRef.current = load;
  pollRef.current = shouldPoll;

  const refetch = useCallback(() => setTick((t) => t + 1), []);

  // A new key (another document or version) starts from a clean slate.
  useEffect(() => {
    setData(undefined);
    setError(undefined);
    setLoading(true);
  }, [key]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    loadRef.current().then(
      (result) => {
        if (cancelled) return;
        setData(result);
        setError(undefined);
        setLoading(false);
        if (pollRef.current(result)) timer = setTimeout(refetch, POLL_MS);
      },
      (err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [key, tick, refetch]);

  return { data, error, loading, refetch };
}
