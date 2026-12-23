import { Component, type ReactNode } from 'react';

/** If the page itself breaks, say so and offer a way on, rather than going blank. */
export default class ErrorBoundary extends Component<{ children: ReactNode }, { broken: boolean }> {
  state = { broken: false };

  static getDerivedStateFromError() {
    return { broken: true };
  }

  render() {
    if (!this.state.broken) return this.props.children;
    return (
      <div className="wrap" role="alert" style={{ maxWidth: 380 }}>
        <h1>Something went wrong</h1>
        <p className="sub">Selects and notes you've already saved are safe. Reload the page to carry on.</p>
        <button onClick={() => location.reload()}>Reload</button>
      </div>
    );
  }
}
