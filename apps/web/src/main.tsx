import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
import "./workspace-panel.css";
import "./git-review.css";
import "./session-review.css";
import "./AutomationPanel.css";
import "./orchestration.css";
import "./harness.css";
import "./management-panels.css";
import "./desktop-browser.css";
import "./terminal.css";
import "./typography.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode><App /></StrictMode>,
);
