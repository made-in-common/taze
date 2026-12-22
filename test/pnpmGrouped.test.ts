import type { CheckOptions, PackageData } from '../src'
import process from 'node:process'
import { expect, it, vi } from 'vitest'
import { CheckPackages } from '../src'

// Captures the YAML that a write would put on disk.
let output: string | undefined

vi.mock('node:fs/promises', async importActual => ({
  ...await importActual<typeof import('node:fs/promises')>(),
  writeFile(_path: string, data: any) {
    output = data.toString()
    return Promise.resolve()
  },
}))

const { fetchPackageMock, fetchPackagesBatchMock } = vi.hoisted(() => ({
  fetchPackageMock: vi.fn(),
  fetchPackagesBatchMock: vi.fn(),
}))

vi.mock('../src/utils/packument.ts', async importActual => ({
  ...await importActual<typeof import('../src/utils/packument')>(),
  fetchPackage: fetchPackageMock,
  fetchPackagesBatch: fetchPackagesBatchMock,
}))

const packageData: Record<string, PackageData> = {
  vue: {
    tags: { latest: '3.5.0' },
    versions: ['3.4.0', '3.5.0'],
  },
  react: {
    tags: { latest: '19.0.0' },
    versions: ['18.0.0', '19.0.0'],
  },
  esbuild: {
    tags: { latest: '0.21.0' },
    versions: ['0.20.0', '0.21.0'],
  },
}

fetchPackageMock.mockImplementation(async (spec: string) => packageData[spec])
fetchPackagesBatchMock.mockImplementation(async (specs: string[]) => new Map(specs.map(spec => [spec, packageData[spec]])))

it('updates pnpm grouped catalogs and overrides in place', async () => {
  const options: CheckOptions = {
    cwd: `${process.cwd()}/test/fixtures/pnpm-grouped`,
    loglevel: 'silent',
    mode: 'major',
    write: true,
    force: true,
  }

  await CheckPackages(options, {})

  expect(output).toMatchInlineSnapshot(`
    "packages:
      - 'packages/*'

    catalog:
      mode: strict
      unused: prune
      entries:
        # keep in sync with the docs
        vue: ^3.5.0

    catalogs:
      react18:
        unused: ignore
        entries:
          react: ^19.0.0

    overrides:
      unused: ignore
      rules:
        'vite@5>esbuild': ^0.21.0
    "
  `)
})
