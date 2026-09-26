import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";

// A render-phase throw anywhere would otherwise unmount the whole board and
// leave a blank page.
class Boundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="p-6 text-center text-sm text-zinc-400">
        Something went wrong.{" "}
        <a href="/" className="font-semibold text-amber-300 underline">
          Reload
        </a>
      </div>
    );
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Boundary>
      <App />
    </Boundary>
  </React.StrictMode>,
);
