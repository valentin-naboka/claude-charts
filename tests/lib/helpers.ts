// Shared test helpers: fixtures read from disk, and a seeded generator.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

export const FIXTURE_DIR = join(import.meta.dir, '..', 'fixtures')

export function fixture(key: string): string {
  return readFileSync(join(FIXTURE_DIR, key), 'utf8')
}

/** Every fixture key (path under tests/fixtures/), README excluded. */
export function fixtureKeys(): string[] {
  const walk = (d: string): string[] => readdirSync(d).flatMap(n => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]))
  return walk(FIXTURE_DIR)
    .filter(p => !p.endsWith('README.md'))
    .map(p => relative(FIXTURE_DIR, p))
    .sort()
}

/** 2026-01-15T09:30:05Z, the end of the requests fixture's window. */
export const NOW = Date.UTC(2026, 0, 15, 9, 30, 5)

/** A deterministic pseudo-random generator for property tests. */
export function rng(seed = 1): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}
