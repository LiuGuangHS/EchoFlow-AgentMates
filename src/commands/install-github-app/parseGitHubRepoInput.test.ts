import { describe, expect, test } from 'bun:test'
import { parseGitHubRepoInput } from './parseGitHubRepoInput.js'

describe('GitHub App repository selection', () => {
  test.each([
    'My-Team/project.v2',
    'github.com/My-Team/project.v2',
    'https://github.com/My-Team/project.v2.git',
    ' https://GITHUB.COM/My-Team/project.v2/?tab=readme#intro ',
    'git@github.com:My-Team/project.v2.git',
    'ssh://git@github.com/My-Team/project.v2.git',
    'git://github.com/My-Team/project.v2.git',
  ])('extracts the owner and repository from %s', input => {
    expect(parseGitHubRepoInput(input)).toBe('My-Team/project.v2')
  })

  test.each([
    'https://mirror.example.org/github.com/My-Team/project.v2',
    'https://github.com/My-Team/project.v2/issues',
    'https://github.com/My-Team',
    'My-Team/',
  ])('does not select a repository for %s', input => {
    expect(parseGitHubRepoInput(input)).toBeNull()
  })
})
