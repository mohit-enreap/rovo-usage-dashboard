import React from "react";
import ReactDOM from "react-dom";

// Load the Atlassian CSS reset FIRST, so App.css (imported inside App)
// comes after it and its styles always take priority.
import "@atlaskit/css-reset";
import App from "./App";

/*
 * ErrorBoundary
 * -------------
 * If any part of the page throws an error while rendering, React 16
 * would unmount everything and leave a blank Jira page. This catches
 * the error and shows a friendly message with a reload button instead.
 * The class names reuse styles that already exist in App.css.
 */
class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // Visible in the browser console and in `forge tunnel` output.
    // eslint-disable-next-line no-console
    console.error("Rovo usage dashboard crashed:", error, info);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="page">
        <div className="message">
          <span className="message__art" aria-hidden="true">
            !
          </span>
          <h2>Something went wrong on this page</h2>
          <p className="subtle">
            {String(this.state.error.message || this.state.error)}
          </p>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => window.location.reload()}
          >
            Reload the dashboard
          </button>
        </div>
      </div>
    );
  }
}

ReactDOM.render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
  document.getElementById("root"),
);
