import { useEffect, useState } from "react";

type Health = "checking" | "ok" | "unreachable";

// Skeleton only (M1): proves the web -> nginx -> API path works.
// The review UI is milestone M5.
export function App() {
  const [health, setHealth] = useState<Health>("checking");

  useEffect(() => {
    fetch("/api/health")
      .then((res) => setHealth(res.ok ? "ok" : "unreachable"))
      .catch(() => setHealth("unreachable"));
  }, []);

  return (
    <main style={{ fontFamily: "system-ui, sans-serif", padding: "2rem" }}>
      <h1>Document review</h1>
      <p>API: {health}</p>
    </main>
  );
}
