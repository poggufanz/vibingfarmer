// Small app/page render-error boundary: a short human message plus an explicit reload action.
// Never renders the caught error or any surrounding app/wallet state into the fallback.
import { Component } from 'react'
import { PageSkeleton } from '../ui/Skeleton.jsx'

const reloadPage = () => {
  if (typeof window !== 'undefined' && window.location?.reload) window.location.reload()
}

function ErrorFallback({ onReload }) {
  return (
    <div className="pc-route" role="alert">
      <div className="pc-status-notice pc-status-notice--danger">
        <div className="pc-status-notice-body">
          <p className="pc-status-notice-title">Something went wrong</p>
          <p className="pc-status-notice-label">Reload the page to try again.</p>
        </div>
        <div className="pc-status-notice-action">
          <button type="button" className="btn btn-primary" onClick={onReload}>
            Reload
          </button>
        </div>
      </div>
    </div>
  )
}

export class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false }
    this.reload = props.onReload || reloadPage
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidUpdate(prevProps) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false })
    }
  }

  render() {
    if (this.state.failed) return <ErrorFallback onReload={this.reload} />
    return this.props.children
  }
}

// Every lazy route waits behind the same outline, so nothing jumps when the page arrives.
export function RouteLoading({ label }) {
  return <PageSkeleton label={label} />
}
