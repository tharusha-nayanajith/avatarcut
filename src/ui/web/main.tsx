import { StrictMode, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { Icon, Link, usePath } from "./ui.js";
import { Home } from "./pages/Home.js";
import { ProjectPage } from "./pages/Project.js";
import { NewProject } from "./pages/NewProject.js";
import { Characters } from "./pages/Characters.js";
import { SettingsPage } from "./pages/Settings.js";
import "./styles.css";

function Rail({ path }: { path: string }) {
  const item = (to: string, icon: ReactElement, label: string, active: boolean) => (
    <Link to={to} className={`rail-item${active ? " rail-active" : ""}`} title={label}>
      {icon}
    </Link>
  );
  return (
    <nav className="rail">
      <Link to="/" className="rail-logo" title="AvatarCut">
        <span />
      </Link>
      {item("/new", Icon.plus, "New video", path === "/new")}
      {item("/", Icon.boards, "Videos", path === "/" || path.startsWith("/p/"))}
      {item("/characters", Icon.person, "Characters", path.startsWith("/characters"))}
      <div className="rail-spacer" />
      {item("/settings", Icon.gear, "Settings", path.startsWith("/settings"))}
    </nav>
  );
}

function App() {
  const path = usePath();
  const project = /^\/p\/([a-z0-9]+)/.exec(path);
  let page: ReactElement;
  if (project) page = <ProjectPage key={project[1]} id={project[1]} />;
  else if (path === "/new") page = <NewProject />;
  else if (path.startsWith("/characters")) page = <Characters />;
  else if (path.startsWith("/settings")) page = <SettingsPage />;
  else page = <Home />;
  return (
    <>
      <div className="glow glow-a" />
      <div className="glow glow-b" />
      <Rail path={path} />
      <main className="main">{page}</main>
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
