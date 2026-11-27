import { DocumentDetail } from "./components/DocumentDetail.js";
import { DocumentList } from "./components/DocumentList.js";
import { useRoute } from "./router.js";

export function App() {
  const route = useRoute();
  return (
    <div className="app">
      <nav className="topbar">
        <a href="#/" className="brand">
          Document review
        </a>
      </nav>
      {route.page === "list" ? (
        <DocumentList />
      ) : (
        // key: a different document or version starts with fresh state.
        <DocumentDetail key={`${route.id}:${route.version ?? ""}`} id={route.id} version={route.version} />
      )}
    </div>
  );
}
