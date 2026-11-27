import { useEffect, useState } from "react";

// A two-route hash router: enough for this app, no dependency.
//   #/                              document list
//   #/documents/<id>[?version=N]    document detail
export type Route = { page: "list" } | { page: "document"; id: string; version?: number };

export function parseHash(hash: string): Route {
  const m = /^#\/documents\/([^?]+)(?:\?version=(\d+))?$/.exec(hash);
  if (!m) return { page: "list" };
  return { page: "document", id: decodeURIComponent(m[1]!), version: m[2] ? Number(m[2]) : undefined };
}

export const documentHref = (id: string, version?: number) =>
  `#/documents/${encodeURIComponent(id)}${version ? `?version=${version}` : ""}`;

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parseHash(window.location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return route;
}
