import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initDesktopDocument } from "../desktop";
import { ShellApp } from "./ShellApp";
import "../tokens.css";
import "./shell.css";

initDesktopDocument();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ShellApp />
  </StrictMode>,
);
