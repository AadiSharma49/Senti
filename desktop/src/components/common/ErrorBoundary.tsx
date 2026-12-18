import React, { Component, ErrorInfo, ReactNode } from 'react'
import { useCrashReportStore } from '../../state/crashReportStore'

interface Props {
  children: ReactNode
  name?: string
}

interface State {
  hasError: boolean
  error: Error | null
}

export default class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props)
    this.state = { hasError: false, error: null }
  }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[ErrorBoundary:${this.props.name || 'root'}]`, error.message, error.stack, info.componentStack)
    // Kept locally (scrubbed in main) whether or not sending is switched on.
    // The person decides later, in Settings, whether any of it leaves this PC.
    try {
      const frames = (info.componentStack ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .slice(0, 10)
      void useCrashReportStore.getState().record(error, frames)
    } catch {
      // Reporting a crash must never become the next crash.
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          style={{
            background: '#0C0C0E',
            color: '#F5F3EE',
            width: '100vw',
            height: '100vh',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            fontFamily:
              "'Segoe UI Variable Text', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif",
            padding: '40px',
            boxSizing: 'border-box',
          }}
        >
          <div
            style={{
              background: '#16161C',
              border: '1px solid rgba(248, 113, 113, 0.36)',
              borderRadius: '20px',
              padding: '28px',
              maxWidth: '640px',
              width: '100%',
              boxShadow: '0 24px 56px -18px rgba(0, 0, 0, 0.85)',
            }}
          >
            <div
              style={{
                color: '#FCA5A5',
                fontFamily: "'Cascadia Code', Consolas, monospace",
                fontSize: '0.7rem',
                fontWeight: 600,
                marginBottom: '8px',
                textTransform: 'uppercase',
                letterSpacing: '0.16em',
              }}
            >
              Location: {this.props.name || 'root'}
            </div>
            <h1
              style={{
                fontSize: '1.25rem',
                fontWeight: 600,
                marginBottom: '12px',
                color: '#F5F3EE',
              }}
            >
              COMPONENT CRASH DETECTED
            </h1>
            <div
              style={{
                background: '#08080A',
                border: '1px solid #23232C',
                borderRadius: '10px',
                padding: '14px 16px',
                marginBottom: '14px',
                color: '#FCA5A5',
                fontSize: '0.875rem',
                wordBreak: 'break-word',
              }}
            >
              {this.state.error?.message || 'Unknown error'}
            </div>
            <div
              style={{
                color: '#BCB8B0',
                fontSize: '0.75rem',
                fontFamily: "'Cascadia Code', Consolas, monospace",
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: '260px',
                overflow: 'auto',
              }}
            >
              {this.state.error?.stack}
            </div>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}
