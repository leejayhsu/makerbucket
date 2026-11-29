import { FluxProvider } from "@fluxui-dev/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <FluxProvider appearance={false} toast={false}>
      <App />
    </FluxProvider>
  </StrictMode>,
);
