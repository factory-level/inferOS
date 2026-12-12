import { useState, FormEvent } from 'react'
import { Link } from '@tanstack/react-router'
import { RpcStub } from 'capnweb'
import { PublicApi } from '@gadgets/workshop-shared/api'
import { Input, Button, Banner, Loader } from '@cloudflare/kumo'
import { hashPassword } from './passwordHash'
import { useServerConfig, useServerConfigError, useSiteName } from './ServerConfigContext'
import { useDocumentTitle } from './useDocumentTitle'
import { useConnectionLost } from './RpcContext'
import OAuthButtons from './components/auth/OAuthButtons'
import SiteLogo from './components/SiteLogo'
import SignOutWarning, { type SignOutWarningKind } from './features/auth/SignOutWarning'


interface LoginPageProps {
  rpcStub: RpcStub<PublicApi>
  onLoginSuccess?: () => void
  /** Why the last sign-out may not have ended everything on the server (useAuth's `signOutWarning`). */
  signOutWarning?: SignOutWarningKind | null
  onDismissSignOutWarning?: () => void
}

export default function LoginPage({ rpcStub, onLoginSuccess, signOutWarning, onDismissSignOutWarning }: LoginPageProps) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const serverConfig = useServerConfig()
  const serverConfigError = useServerConfigError()
  const siteName = useSiteName()
  const connectionLost = useConnectionLost()
  useDocumentTitle('Sign in')

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!username || !password || loading) return
    setLoading(true)
    setError(null)

    try {
      const passwordHash = await hashPassword(username, password)
      const token = await rpcStub.login(username, passwordHash)
      if (token) {
        localStorage.setItem('authToken', token)
        if (onLoginSuccess) {
          onLoginSuccess()
        } else {
          window.location.reload()
        }
      } else {
        setError('Invalid username or password')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Login failed')
    } finally {
      setLoading(false)
    }
  }

  // Until the deployment config loads we don't know which auth methods are enabled, so don't guess:
  // defaulting to the password form would show it even where it's disabled (and hide configured
  // OAuth providers). This is especially important when the server is unreachable — serverConfig
  // stays null — so render a loading / connection state instead of a misconfigured form.
  if (!serverConfig) {
    if (serverConfigError && !connectionLost) {
      return (
        <div
          role="alert"
          className="flex h-full min-h-0 flex-col items-center justify-center gap-4 overflow-y-auto bg-kumo-base px-4 py-8"
        >
          <p className="text-sm text-kumo-danger text-center">
            Couldn&apos;t load deployment settings.
          </p>
          <Button variant="secondary" onClick={() => window.location.reload()}>Reload</Button>
        </div>
      )
    }
    return (
      <div className="flex h-full min-h-0 flex-col items-center justify-center gap-4 overflow-y-auto bg-kumo-base px-4 py-8">
        <Loader size="lg" />
        <p className="text-sm text-kumo-subtle text-center">
          {connectionLost ? "Can't reach the server. Retrying…" : 'Loading…'}
        </p>
      </div>
    )
  }

  const authVendors = serverConfig.authVendors ?? []
  const passwordAuthEnabled = serverConfig.passwordAuthEnabled

  return (
    <main className="flex h-full min-h-0 flex-col items-center justify-start overflow-y-auto bg-kumo-base px-4 py-8">

      <div className="my-auto w-full max-w-md px-2 sm:px-6">
        <header className="mb-7">
          <div className="flex items-center gap-3">
            <SiteLogo size={32} />
            <h1 className="min-w-0 text-xl font-semibold text-kumo-default [overflow-wrap:anywhere]">{siteName}</h1>
          </div>
          <img src="/inferlab-lines.svg" alt="" className="my-6 h-12 w-full" />
          <p className="text-2xl font-semibold tracking-tight text-kumo-default">{passwordAuthEnabled || authVendors.length ? 'Sign in to your account' : 'Account access'}</p>
          <p className="mt-2 text-sm text-kumo-subtle">Work with apps and agents in your workspace.</p>
        </header>

        {signOutWarning && <SignOutWarning kind={signOutWarning} onDismiss={() => onDismissSignOutWarning?.()} />}

        {passwordAuthEnabled && (
          <form onSubmit={handleSubmit} className="space-y-4">
            <Input
              className="w-full h-11"
              label="Username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoFocus
              autoComplete="username"
              disabled={loading}
              placeholder="your-username"
            />

            <Input
              className="w-full h-11"
              type="password"
              label="Password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              disabled={loading}
            />

            {error && (
              <Banner variant="error" title={error} />
            )}

            <Button
              type="submit"
              variant="primary"
              disabled={!username || !password}
              loading={loading}
              className="w-full min-h-11 justify-center"
              size="lg"
            >
              Sign in
            </Button>
          </form>
        )}

        {/* Gatekeeper sign-in options, shown whenever any auth vendor is configured. */}
        {authVendors.length > 0 && (
          <div className={passwordAuthEnabled ? 'mt-6' : ''}>
            {passwordAuthEnabled && (
              <div className="flex items-center gap-3 mb-4">
                <div className="h-px flex-1 bg-kumo-line" />
                <span className="text-xs text-kumo-subtle">or</span>
                <div className="h-px flex-1 bg-kumo-line" />
              </div>
            )}
            {!passwordAuthEnabled && error && (
              <Banner variant="error" title={error} className="mb-4" />
            )}
            <OAuthButtons rpcStub={rpcStub} vendors={authVendors} onSuccess={onLoginSuccess} />
          </div>
        )}

        {passwordAuthEnabled && serverConfig.signupsEnabled && (
          <p className="text-center text-sm text-kumo-subtle mt-6">
            Don’t have an account?{' '}
            <Link to="/signup" className="text-kumo-brand hover:underline font-medium">
              Create one
            </Link>
          </p>
        )}

        {!passwordAuthEnabled && authVendors.length === 0 && (
          <Banner variant="default" title="Sign-in is unavailable"
            description="Ask your administrator to enable a sign-in method for this site." />
        )}
      </div>
    </main>
  )
}
