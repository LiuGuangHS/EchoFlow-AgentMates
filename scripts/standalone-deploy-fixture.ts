import { expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { parse } from 'yaml'

export const root = resolve(import.meta.dir, '..')
export const deploy = join(root, 'deploy/standalone')
export const read = (name: string) => readFileSync(join(deploy, name), 'utf8')

export function assertStandaloneTemplates() {
  const compose = parse(read('docker-compose.yml'))
  const { server, proxy } = compose.services
  expect(server.ports).toEqual(['443:8443'])
  expect(server.volumes).toContain('state:/state')
  expect(server.read_only && proxy.read_only).toBe(true)
  expect(proxy.network_mode).toBe('service:server')
  expect(proxy.ports).toBeUndefined()
  expect(proxy.secrets).toEqual(['fullchain', 'privkey'])
  expect(proxy.user).toBe('1000:1000')
  const dockerfile = read('Dockerfile')
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).packageManager.split('@')[1]
  expect(dockerfile).toContain('FROM oven/bun:' + version)
  expect(dockerfile).toContain('USER bun')
  expect(dockerfile).toContain('--frozen-lockfile')
  expect(dockerfile).not.toContain('COPY . ')
  const nginx = read('nginx/echoflow.conf.example')
  const caddy = read('caddy/Caddyfile.example')
  for (const config of [nginx, caddy]) {
    expect(config).toContain('127.0.0.1:17463')
    expect(config).not.toContain('3456')
    expect(config).toContain('/api/remote-host/sync/')
    expect(config).not.toMatch(/\$request_uri|\$http_authorization/)
  }
  expect(nginx).toContain('proxy_set_header Upgrade $http_upgrade')
  expect(nginx).toContain('client_max_body_size 16m')
  expect(nginx).toContain('client_max_body_size 2m')
  expect(caddy).toContain('max_size 16777216')
  expect(caddy).toContain('max_size 2097152')
}

export function dockerContextFilter() {
  const rules = read('Dockerfile.dockerignore').split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => ({ include: line.startsWith('!'), pattern: new Bun.Glob(line.replace(/^!/, '')) }))
  return (path: string) => {
    const name = relative(root, path).split(sep).join('/')
    const rule = rules.findLast(({ pattern }) => pattern.match(name) || pattern.match(name + '/'))
    return rule?.include ?? true
  }
}

export function parseDeploymentCopy(line: string) {
  const paths = line.trim().split(/\s+/).slice(1)
  const sourceStage = paths[0]?.startsWith('--from=') ? paths.shift()!.slice(7) : undefined
  if (sourceStage) {
    if (!paths[0]?.startsWith('/opt/echoflow/')) throw new Error('Unexpected stage path: ' + line)
    paths[0] = paths[0].slice('/opt/echoflow/'.length) || '.'
  }
  if (paths.length < 2 || paths.some(path => !/^[\w./-]+$/.test(path) || path.startsWith('/') || path.split('/').includes('..'))) {
    throw new Error('Unsupported standalone COPY: ' + line)
  }
  const dest = paths.pop()!
  return { sourceStage, paths, dest }
}
