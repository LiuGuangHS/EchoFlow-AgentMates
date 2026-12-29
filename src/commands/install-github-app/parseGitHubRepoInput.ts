export function parseGitHubRepoInput(input: string): string | null {
  const value = input.trim()
  const remote = value.replace(/^(?:git@)?github\.com[:/]/i, 'https://github.com/')
  const url = URL.parse(remote)
  if (url) {
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null
    if (url.hostname.toLowerCase() !== 'github.com') return null
  }

  const path = url ? url.pathname.slice(1) : value
  const repo = path.replace(/\/$/, '').replace(/\.git$/, '')
  return /^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repo) ? repo : null
}
